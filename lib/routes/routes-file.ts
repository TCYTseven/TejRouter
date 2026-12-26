import { formatTarget, parseTarget, RoutesError } from "./targets";
import { ROUTES_FILE, type ClassifierModel, type Evidence, type LearnedFrom, type Prefer, type Route, type RoutesFile, type StrategyResult } from "./types";

export { RoutesError };

type Raw = Record<string, unknown>;

const PREFER: Prefer[] = ["cost", "speed", "accuracy"];

const show = (v: unknown) => (v === undefined ? "nothing" : (JSON.stringify(v) ?? String(v)).slice(0, 60));

/** Reads fields of a parsed file and says where a wrong one is, such as `routes.code.to`. */
class Reader {
  constructor(private readonly file: string) {}

  fail(where: string, problem: string): never {
    throw new RoutesError(`${this.file}: ${where} ${problem}`);
  }

  object(v: unknown, where: string, fields?: string[]): Raw {
    if (!v || typeof v !== "object" || Array.isArray(v)) this.fail(where, `must be an object, got ${show(v)}.`);
    if (fields) {
      // A misspelled field would otherwise be ignored in silence. "$schema" and "_comment" are welcome.
      const odd = Object.keys(v as Raw).find((k) => !fields.includes(k) && !/^[$_/]/.test(k));
      if (odd !== undefined) this.fail(where, `has an unknown field "${odd}". It can have ${fields.join(", ")}.`);
    }
    return v as Raw;
  }

  number(v: unknown, where: string): number {
    return typeof v === "number" && Number.isFinite(v) ? v : this.fail(where, `must be a number, got ${show(v)}.`);
  }

  numberOrNull(v: unknown, where: string): number | null {
    return v === null || v === undefined ? null : this.number(v, where);
  }

  string(v: unknown, where: string): string {
    return typeof v === "string" ? v : this.fail(where, `must be text, got ${show(v)}.`);
  }

  oneOf<T extends string>(v: unknown, where: string, values: T[]): T {
    return values.includes(v as T) ? (v as T) : this.fail(where, `must be ${values.map((x) => `"${x}"`).join(" or ")}, got ${show(v)}.`);
  }

  target(v: unknown, where: string): string {
    const text = this.string(v, where);
    try {
      return formatTarget(parseTarget(text));
    } catch (e) {
      this.fail(where, `is not a router or model. ${(e as Error).message}`);
    }
  }

  /** Object.fromEntries makes own fields, so a kind or a word called "__proto__" stays plain data. */
  map<T>(v: unknown, where: string, read: (value: unknown, where: string) => T): Record<string, T> {
    return Object.fromEntries(Object.entries(this.object(v, where)).map(([k, x]) => [k, read(x, `${where}.${k}`)]));
  }

  route(v: unknown, where: string): Route {
    if (typeof v === "string") return { to: this.target(v, where), fallbacks: [] };
    const o = this.object(v, where, ["to", "fallbacks", "evidence"]);
    if (o.to === undefined) this.fail(where, 'needs a "to", such as "openrouter=openai/gpt-4o-mini".');
    const to = this.target(o.to, `${where}.to`);
    const list = o.fallbacks ?? [];
    if (!Array.isArray(list)) this.fail(`${where}.fallbacks`, `must be a list of routers or models, got ${show(list)}.`);
    const fallbacks = unique(list.map((x, i) => this.target(x, `${where}.fallbacks[${i}]`))).filter((x) => x !== to);
    return { to, fallbacks, ...(o.evidence == null ? {} : { evidence: this.evidence(o.evidence, `${where}.evidence`) }) };
  }

  result(o: Raw, where: string): StrategyResult {
    return {
      accuracy: this.number(o.accuracy, `${where}.accuracy`),
      costUsd: this.numberOrNull(o.costUsd, `${where}.costUsd`),
      latencyMs: this.numberOrNull(o.latencyMs, `${where}.latencyMs`),
    };
  }

  evidence(v: unknown, where: string): Evidence {
    const o = this.object(v, where);
    return { tasks: this.number(o.tasks, `${where}.tasks`), ...this.result(o, where) };
  }

  learned(v: unknown): LearnedFrom {
    const o = this.object(v, "learned");
    const best = this.object(o.best, "learned.best");
    return {
      runId: this.string(o.runId, "learned.runId"),
      runName: this.string(o.runName, "learned.runName"),
      tasks: this.number(o.tasks, "learned.tasks"),
      prefer: this.oneOf(o.prefer, "learned.prefer", PREFER),
      maxLoss: this.number(o.maxLoss, "learned.maxLoss"),
      strategy: this.oneOf(o.strategy, "learned.strategy", ["by-kind", "single"]),
      heldOut: this.result(this.object(o.heldOut, "learned.heldOut"), "learned.heldOut"),
      // Shown for comparison only, so a router that has since left the registry does not break the file.
      best: { to: this.string(best.to, "learned.best.to"), ...this.result(best, "learned.best") },
    };
  }

  classifier(v: unknown): ClassifierModel {
    const o = this.object(v, "classifier");
    const numbers = (x: unknown, where: string) => this.map(x, where, (n, at) => this.number(n, at));
    return {
      minScore: this.number(o.minScore, "classifier.minScore"),
      minLead: this.number(o.minLead, "classifier.minLead"),
      weights: numbers(o.weights, "classifier.weights"),
      kinds: this.map(o.kinds, "classifier.kinds", numbers),
    };
  }
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/**
 * Read a routes file. Files written by hand can be as short as {"default": "openrouter"}: a target
 * can stand in for a route, and `fallbacks`, `routes` and the version can be left out.
 * Throws RoutesError saying what to change. `name` is the file's name in those messages.
 */
export function parseRoutes(text: string, name: string = ROUTES_FILE): RoutesFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new RoutesError(text.trim() ? `${name} is not valid JSON: ${(e as Error).message}` : `${name} is empty.`);
  }
  const r = new Reader(name);
  const o = r.object(parsed, "the file", ["version", "createdAt", "default", "routes", "learned", "classifier"]);
  if (o.version !== undefined && o.version !== 1) r.fail("version", `must be 1, got ${show(o.version)}. A newer TejRouter may have written this file.`);
  if (o.default == null) r.fail("default", 'is missing. Add where requests go when their kind is not known, such as "default": "openrouter".');
  const routes = r.map(o.routes ?? {}, "routes", (v, where) => r.route(v, where));
  if (Object.keys(routes).some((kind) => !kind.trim())) r.fail("routes", "has a route without a name.");
  return {
    version: 1,
    createdAt: o.createdAt == null ? "" : r.string(o.createdAt, "createdAt"),
    default: r.route(o.default, "default"),
    routes,
    ...(o.learned == null ? {} : { learned: r.learned(o.learned) }),
    ...(o.classifier == null ? {} : { classifier: r.classifier(o.classifier) }),
  };
}

/** Routes without a file: everything goes to the first target, the rest are its fallbacks. */
export function singleRoute(targets: string[]): RoutesFile {
  const [to, ...rest] = unique(targets.map((t) => formatTarget(parseTarget(t))));
  if (to === undefined) throw new RoutesError("Name at least one router or model, such as openrouter=openai/gpt-4o-mini.");
  return { version: 1, createdAt: new Date().toISOString(), default: { to, fallbacks: rest }, routes: {} };
}

/** The route of a kind, or null when it has none. Kinds are user text, so "constructor" must not find Object's. */
export function routeFor(file: RoutesFile, kind: string): Route | null {
  return Object.hasOwn(file.routes, kind) ? file.routes[kind] : null;
}
