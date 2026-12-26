import { existsSync, promises as fs } from "node:fs";
import { createGateway } from "@/lib/gateway/gateway";
import { serveGateway } from "@/lib/gateway/http";
import { createTrafficLog, trafficDir } from "@/lib/gateway/log";
import type { TrafficRecord } from "@/lib/gateway/types";
import { isConfigured, resolveProvider } from "@/lib/providers/server";
import { classify, formatTarget, parseRoutes, parseTarget, promptText, routeFor, ROUTES_FILE, singleRoute, type Prefer, type Route, type RoutesFile } from "@/lib/routes";
import { ms, pct, usd } from "@/components/report/format";
import { colorOn, noArguments, number, parseArms, UsageError, type Flags } from "./shared";
import { style, textTable } from "./render";

export const DEFAULT_PORT = 4141;
const DEFAULT_TIMEOUT_S = 120;
/** Node's fetch gives up by itself after this long without data. */
export const MAX_TIMEOUT_S = 300;

/** What a target is missing, or null when it can be called. */
export function missingFor(target: string): string | null {
  const t = parseTarget(target);
  const r = resolveProvider(t.providerId);
  if (!r) return "is not a known router";
  if (!isConfigured(r)) return `needs ${[!r.apiKey && r.spec.keyEnvs[0], !r.baseUrl && r.spec.baseUrlEnv].filter(Boolean).join(" and ")} in .env.local`;
  if (!t.model && !r.defaultModel) return `needs a model: write ${t.providerId}=<model>, or set ${r.spec.modelEnv}`;
  return null;
}

/**
 * Leave out the targets that cannot be called from here, so a request never waits on one.
 * A kind with none left goes where the default route goes; a default with none left is an error.
 */
export function usableRoutes(routes: RoutesFile): { routes: RoutesFile; problems: string[]; toDefault: string[] } {
  const why = new Map<string, string>();
  const keep = (route: Route): Route | null => {
    const usable = [route.to, ...route.fallbacks].filter((t) => {
      const problem = missingFor(t);
      if (problem) why.set(t, problem);
      return !problem;
    });
    if (!usable.length) return null;
    // Evidence belongs to the target it was measured on.
    const { evidence, ...rest } = route;
    return { ...rest, to: usable[0], fallbacks: usable.slice(1), ...(evidence && usable[0] === route.to ? { evidence } : {}) };
  };
  const problems = () => [...why].map(([target, problem]) => `${target} ${problem}`);
  const fallback = keep(routes.default);
  if (!fallback) throw new UsageError(`No router or model of the default route can be called: ${problems().join("; ")}.`);
  const toDefault: string[] = [];
  const kinds = Object.entries(routes.routes).map(([kind, r]): [string, Route] => {
    const kept = keep(r);
    if (!kept) toDefault.push(kind);
    return [kind, kept ?? { to: fallback.to, fallbacks: fallback.fallbacks }];
  });
  return { routes: { ...routes, default: fallback, routes: Object.fromEntries(kinds) }, problems: problems(), toDefault };
}

/** Say on stderr what usableRoutes left out. */
function explainSkipped({ problems, toDefault }: { problems: string[]; toDefault: string[] }): void {
  for (const p of problems) console.error(`Skipped: ${p}.`);
  for (const kind of toDefault) console.error(`${kind} goes to the default route, because none of its own routers or models can be called.`);
}

export async function readRoutes(file: string): Promise<RoutesFile> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    throw new UsageError(`Could not read the routes file ${file}. \`tejrouter learn\` writes one from a benchmark run.`);
  }
  return parseRoutes(text, file);
}

/** --routes, else --routers in order, else the routes file in this directory, else every router with a key. */
async function pickRoutes(flags: Flags): Promise<{ routes: RoutesFile; from: string }> {
  if (flags.routes && flags.routers) throw new UsageError("Use --routes or --routers, not both.");
  if (flags.routes || (!flags.routers && existsSync(ROUTES_FILE))) {
    const file = flags.routes ?? ROUTES_FILE;
    return { routes: await readRoutes(file), from: file };
  }
  const targets = parseArms(flags).map((a) => formatTarget(a));
  return { routes: singleRoute([...new Set(targets)]), from: flags.routers ? "--routers" : "every router with a key" };
}

const arrow = (r: Route) => [r.to, ...r.fallbacks].join(", then ");

export interface Running {
  url: string;
  routes: RoutesFile;
  requests: number;
  spentUsd: number;
  close(): Promise<void>;
}

/** Start the endpoint. `serve` keeps it open until Ctrl-C. */
export async function startServer(flags: Flags, onRecord?: (r: TrafficRecord) => void): Promise<Running & { from: string; problems: string[]; toDefault: string[] }> {
  const port = number(flags, "port", { int: true, min: 0 }) ?? DEFAULT_PORT;
  if (port > 65535) throw new UsageError(`--port must be at most 65535, got "${flags.port}".`);
  const timeoutS = number(flags, "timeout", { min: 1 }) ?? DEFAULT_TIMEOUT_S;
  if (timeoutS > MAX_TIMEOUT_S) {
    throw new UsageError(`--timeout must be at most ${MAX_TIMEOUT_S} seconds, got "${flags.timeout}". Node ends a call by itself after ${MAX_TIMEOUT_S} seconds without data, so a longer limit would not hold.`);
  }
  const maxSpendUsd = number(flags, "max-spend", { min: 0 });
  const host = flags.host ?? "127.0.0.1";
  const apiKey = process.env.TEJROUTER_SERVE_KEY?.trim() || null;
  if (!["127.0.0.1", "::1", "localhost"].includes(host) && !apiKey) {
    throw new UsageError(`--host ${host} lets other machines spend your router credits. Set TEJROUTER_SERVE_KEY first; callers then send it as their API key.`);
  }
  const picked = await pickRoutes(flags);
  const { routes, problems, toDefault } = usableRoutes(picked.routes);

  const log = createTrafficLog();
  const gateway = createGateway({
    routes,
    resolve: resolveProvider,
    timeoutMs: timeoutS * 1000,
    record: Boolean(flags.record),
    ...(maxSpendUsd != null ? { maxSpendUsd } : {}),
    apiKey,
    onRecord: (r) => {
      log.append(r);
      onRecord?.(r);
    },
  });
  let server: Awaited<ReturnType<typeof serveGateway>>;
  try {
    server = await serveGateway(gateway, { host, port });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") throw new UsageError(`Port ${port} is in use. Pick another with --port.`);
    if (code && ["EACCES", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EINVAL", "ENOTFOUND", "EAI_AGAIN"].includes(code)) throw new UsageError(`Could not listen on ${host}:${port} (${code}).`);
    throw e;
  }
  return {
    url: server.url,
    routes,
    from: picked.from,
    problems,
    toDefault,
    get requests() {
      return gateway.status().requests;
    },
    get spentUsd() {
      return gateway.status().spentUsd;
    },
    async close() {
      await server.close();
      await log.flush();
    },
  };
}

/** One line per request: when, what kind, where it went, how long, how much, and what failed on the way. */
export function requestLine(r: TrafficRecord): string {
  const when = new Date(r.at).toTimeString().slice(0, 8);
  const kind = r.kind ?? (r.reason === "pinned" ? "pinned" : "default");
  const failed = r.failed.map((f) => `${f.target}: ${f.error.replace(/\s+/g, " ").slice(0, 100)}`);
  if (r.cancelled) return `${when}  ${kind}  the caller hung up after ${ms(r.latencyMs)}`;
  if (!r.ok) return `${when}  ${kind}  failed (${r.status})  ${failed.length ? failed.join("; ") : (r.error ?? "")}`;
  const cost = r.costUsd == null ? "cost unknown" : usd(r.costUsd);
  return `${when}  ${kind} → ${r.target}  ${ms(r.latencyMs)}  ${cost}${failed.length ? `  (after ${failed.join("; ")})` : ""}`;
}

const GOAL: Record<Prefer, string> = { cost: "the lowest cost", speed: "the shortest time", accuracy: "the highest accuracy" };

export async function serve(flags: Flags, positionals: string[]): Promise<number> {
  noArguments("serve", positionals, `To follow a routes file, use --routes ${positionals[0]}.`);
  if (flags.json) throw new UsageError(`serve has no --json. It logs each request as a line of JSON in ${trafficDir()}, and \`tejrouter usage --json\` adds them up.`);
  // Whatever reads the output (`serve | head -1`, a log viewer) may go away. That must not end the endpoint.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE") throw e;
    });
  }
  const st = style(colorOn(process.stdout));
  const running = await startServer(flags, (r) => console.log(r.ok || r.cancelled ? requestLine(r) : st.bad(requestLine(r))));
  const { routes } = running;
  explainSkipped(running);
  const kinds = Object.entries(routes.routes);
  console.log(
    [
      st.bold(`TejRouter is listening on ${running.url}/v1`),
      `Routes from ${running.from}. Point any OpenAI client at that base URL and use the model "tejrouter/auto".`,
      ...(routes.learned ? [`Learned from the run "${routes.learned.runName}" for ${GOAL[routes.learned.prefer]}.`] : []),
      ...(process.env.TEJROUTER_SERVE_KEY?.trim() ? ["Callers must send TEJROUTER_SERVE_KEY as their API key."] : ["Any API key works; your router keys stay here."]),
      "",
      textTable(["Kind of task", "Send to"], [...kinds.map(([k, r]) => [k, arrow(r)]), [kinds.length ? "anything else" : "everything", arrow(routes.default)]]),
      "",
      flags.record ? `Recording prompts and replies in ${trafficDir()}.` : `Logging cost and timing (no prompts) in ${trafficDir()}. Add --record to keep prompts for \`tejrouter collect\`.`,
      ...(flags["max-spend"] !== undefined ? [`New requests are refused once this session has cost ${usd(number(flags, "max-spend"))}.`] : []),
      "Press Ctrl-C to stop.",
      "",
    ].join("\n"),
  );
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  await running.close();
  console.log(`\nStopped after ${running.requests} request${running.requests === 1 ? "" : "s"}, ${running.spentUsd ? "about " : ""}${usd(running.spentUsd)}.${running.requests ? " See `tejrouter usage`." : ""}`);
  return 0;
}

/** Say where a prompt would go and what that is based on, without sending it. */
export async function route(flags: Flags, positionals: string[]): Promise<number> {
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw new UsageError('route needs a prompt: tejrouter route "What is 17% of 2340?"');
  let routes = await readRoutes(flags.routes ?? ROUTES_FILE);
  try {
    // As serve would follow them from here.
    const usable = usableRoutes(routes);
    explainSkipped(usable);
    routes = usable.routes;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message} \`tejrouter serve\` would not start here, so this follows the file as written.`);
  }
  const guess = routes.classifier ? classify(routes.classifier, promptText([{ role: "user", content: prompt }])) : { kind: null, best: [] };
  const own = guess.kind != null ? routeFor(routes, guess.kind) : null;
  const chosen = own ?? routes.default;
  if (flags.json) {
    console.log(JSON.stringify({ kind: guess.kind, scores: guess.best, route: own ? guess.kind : "default", ...chosen }, null, 2));
    return 0;
  }
  const named = Object.keys(routes.routes)[0];
  const byDefault = () => {
    if (guess.kind) return `This looks like ${guess.kind}, which has no route of its own, so it goes to the default: ${chosen.to}.`;
    if (routes.classifier) return `No kind of task is a clear match, so it goes to the default: ${chosen.to}.`;
    if (named) return `These routes have no classifier, so the kind is only known when your app names it, such as tejrouter/${named}. This goes to the default: ${chosen.to}.`;
    return `These routes do not split by kind of task, so it goes to the default: ${chosen.to}.`;
  };
  const near = guess.best.slice(0, 3).map((b) => `${b.kind} ${b.score.toFixed(2)}`).join(", ");
  const e = chosen.evidence;
  console.log(
    [
      own ? `This looks like ${guess.kind}, so it goes to ${chosen.to}.` : byDefault(),
      ...(chosen.fallbacks.length ? [`If that fails: ${chosen.fallbacks.join(", then ")}.`] : []),
      ...(e ? [`In the benchmark it got ${pct(e.accuracy, 0)} of ${e.tasks} ${own ? `${guess.kind} ` : ""}tasks right${e.costUsd != null ? ` at ${usd(e.costUsd)} per answer` : ""}.`] : []),
      ...(near ? [`Closest kinds: ${near}.`] : []),
    ].join("\n"),
  );
  return 0;
}
