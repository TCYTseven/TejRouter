import { getTask } from "@/lib/bench/suites";
import type { BenchArm, BenchRun } from "@/lib/bench/types";
import { formatMs, formatPercent, formatUsd } from "@/lib/client/format";
import { getProviderSpec } from "@/lib/providers/registry";
import { deriveSeed, mean, median, pairedBootstrapMeanDiff } from "@/lib/stats";
import { ClassifierTrainer, classify, stratifiedFolds } from "./classify";
import { formatTarget } from "./targets";
import { kindOf, promptText } from "./text";
import type { Evidence, Prefer, Route, RoutesFile, StrategyResult } from "./types";

/**
 * From a benchmark run to routes: which target to use for which kind of task, and whether
 * splitting by kind is worth it at all. docs/METHODOLOGY.md, "Learned routes", has the method.
 */

/** A run that cannot be learned from. The message says what to do about it. */
export class LearnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LearnError";
  }
}

const MIN_TASKS = 10;
/** A kind with fewer tasks gets no route of its own. */
const MIN_KIND_TASKS = 4;
const MAX_FALLBACKS = 2;
const FOLDS = 10;
/** Below this many tasks each one is held out on its own. */
const LEAVE_ONE_OUT_BELOW = 30;
/** Below this many tasks the routes are called a first guess. */
const FEW_TASKS = 50;
const DEFAULT_MAX_LOSS = 0.02;
/** Splitting by kind has to be at least this much cheaper or faster than one target for everything. */
const MIN_SAVING = 0.1;
/** How sure it has to be that the accuracy given up for that stays within the limit. */
const SURE = 0.8;

export interface LearnOptions {
  /** Task id to prompt text, for runs saved before the prompts were kept with them. */
  texts?: Map<string, string>;
  /** What to optimise once accuracy is close enough (default "cost"). */
  prefer?: Prefer;
  /** Accuracy that may be given up for it (default 0.02 = 2 points). */
  maxLoss?: number;
  seed?: number;
}

/** One router or pinned model, as written in the routes file and as shown to a person. */
export interface NamedTarget {
  to: string;
  label: string;
}

export interface KindReport extends NamedTarget {
  kind: string;
  tasks: number;
  /** False when the kind has too few tasks for a route of its own, so its prompts go to the default. */
  routed: boolean;
  /** What `to` did on this kind. */
  evidence: Evidence;
  /** The most accurate target on this kind. */
  best: NamedTarget & Evidence;
}

export interface LearnReport {
  runId: string;
  runName: string;
  /** Tasks every target was sent, which is what everything here is computed on. */
  tasks: number;
  prefer: Prefer;
  maxLoss: number;
  /** "single" when sending each kind to its own target did not pay off: the routes then hold only a default. */
  strategy: "by-kind" | "single";
  /** Where each kind would go when split by kind, most tasks first. Not in the routes when the strategy is "single". */
  kinds: KindReport[];
  /** Routing by kind, measured on tasks held out while learning; null when there are not two kinds to tell apart. */
  byKind: StrategyResult | null;
  /** Always using one target, most accurate first. */
  singles: (NamedTarget & StrategyResult)[];
  /** Share of held-out prompts whose kind was recognised, and the share of those that were right. */
  recognised: { share: number; right: number | null } | null;
  /** Accuracy of routing by kind minus the most accurate single target's, with a 95% interval (0.01 = 1 point). */
  difference: { value: number; lo: number; hi: number } | null;
  verdict: string[];
  notes: string[];
}

export interface LearnResult {
  routes: RoutesFile;
  report: LearnReport;
}

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

/**
 * What one arm did on one task, averaged over repetitions. A failed call is a wrong answer, and a
 * partly right one counts in part, so the accuracy here is the one the report on the run shows.
 */
interface Outcome {
  score: number;
  costUsd: number | null;
  latencyMs: number | null;
}

interface TaskRow {
  kind: string;
  text: string;
  /** One outcome per arm, in the order of the arms. */
  outcomes: Outcome[];
}

const known = (xs: (number | null | undefined)[]) => xs.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
const orNull = (xs: number[], f: (xs: number[]) => number) => (xs.length ? f(xs) : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function listed(names: string[], max = 4): string {
  const shown = names.length > max ? [...names.slice(0, max - 1), `${names.length - max + 1} more`] : names;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

function readRun(run: BenchRun, texts: Map<string, string> | undefined, notes: string[]): { arms: BenchArm[]; rows: TaskRow[]; builtInOnly: boolean } {
  const cells = new Map<string, Map<string, { score: number[]; cost: number[]; latency: number[]; ok: number }>>();
  for (const s of run.samples) {
    let perArm = cells.get(s.taskId);
    if (!perArm) cells.set(s.taskId, (perArm = new Map()));
    let c = perArm.get(s.armId);
    if (!c) perArm.set(s.armId, (c = { score: [], cost: [], latency: [], ok: 0 }));
    const ok = Boolean(s.result?.ok);
    c.score.push(ok ? Math.max(0, Math.min(1, s.grade?.score || 0)) : 0);
    c.cost.push(...known([s.result?.costUsd]));
    if (ok) {
      c.ok++;
      c.latency.push(...known([s.result.latencyMs]));
    }
  }

  const answered = new Set<string>();
  for (const perArm of cells.values()) for (const [armId, c] of perArm) if (c.ok) answered.add(armId);
  const silent = run.arms.filter((a) => !answered.has(a.id));
  const gone = run.arms.filter((a) => answered.has(a.id) && !getProviderSpec(a.providerId));
  if (silent.length) notes.push(`${listed(silent.map((a) => a.label))} never answered in this run, so ${silent.length === 1 ? "it is" : "they are"} left out.`);
  if (gone.length) notes.push(`${listed(gone.map((a) => a.label))} ${gone.length === 1 ? "is not a router" : "are not routers"} this version of TejRouter knows, so ${gone.length === 1 ? "it is" : "they are"} left out.`);
  const arms = run.arms.filter((a) => !silent.includes(a) && !gone.includes(a));
  if (arms.length < 2) {
    throw new LearnError(
      `Routes need at least two targets to choose between, and ${arms.length ? `only ${arms[0].label} answered in this run` : "none answered in this run"}. Run the benchmark with more, such as --routers openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5.`,
    );
  }

  const shared = run.tasks.filter((t) => arms.every((a) => cells.get(t.id)?.has(a.id)));
  if (shared.length < MIN_TASKS) {
    throw new LearnError(
      `Routes need at least ${MIN_TASKS} tasks that every router was sent, and this run has ${shared.length}. ${run.aborted ? "It was stopped early: run it to the end" : "Run the benchmark on more tasks"}; 50 or more give routes you can rely on.`,
    );
  }
  if (shared.length < run.tasks.length) {
    notes.push(`${plural(run.tasks.length - shared.length, "task was", "tasks were")} not sent to every router${run.aborted ? " because the run was stopped early" : ""}, so ${run.tasks.length - shared.length === 1 ? "it is" : "they are"} left out.`);
  }

  const missing: string[] = [];
  const rows = shared.map((t) => {
    // A text passed in may be the whole prompt; the classifier reads the same excerpt of it as it will live.
    const given = texts?.get(t.id);
    const builtIn = getTask(t.id);
    const text = given !== undefined ? promptText([{ role: "user", content: given }]) : (t.prompt ?? (builtIn && promptText(builtIn.messages)));
    if (text === undefined) missing.push(t.id);
    const outcomes = arms.map((a) => {
      const c = cells.get(t.id)!.get(a.id)!;
      return { score: mean(c.score), costUsd: orNull(c.cost, mean), latencyMs: orNull(c.latency, mean) };
    });
    return { kind: kindOf(t), text: text ?? "", outcomes };
  });
  if (missing.length) {
    throw new LearnError(
      `This run was saved without the prompts of ${plural(missing.length, "task")} (${listed(missing, 3)}), so there is nothing to recognise ${missing.length === 1 ? "its kind" : "their kinds"} by. Pass the tasks file it was run on with --tasks <file>.`,
    );
  }
  return { arms, rows, builtInOnly: shared.every((t) => getTask(t.id) !== undefined) };
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

/** One way of answering a set of tasks, reduced to what the rule looks at. */
interface Candidate {
  accuracy: number;
  costUsd: number | null;
  latencyMs: number | null;
}

/**
 * The rule used everywhere: drop what is more than `maxLoss` less accurate than the best, then take
 * the cheapest (or the fastest) of the rest. An unknown cost or time counts as the worst one.
 * Ties go to the more accurate, then the cheaper, then the one listed first.
 */
function choose(options: Candidate[], prefer: Prefer, maxLoss: number): number {
  const best = Math.max(...options.map((o) => o.accuracy));
  const cost = (o: Candidate) => o.costUsd ?? Infinity;
  const wanted = (o: Candidate) => (prefer === "cost" ? cost(o) : prefer === "speed" ? (o.latencyMs ?? Infinity) : -o.accuracy);
  // Infinity - Infinity is NaN, which would break the ordering.
  const compare = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
  return options
    .map((o, i) => ({ o, i }))
    .filter(({ o }) => o.accuracy >= best - maxLoss - 1e-9)
    .sort((a, b) => compare(wanted(a.o), wanted(b.o)) || compare(b.o.accuracy, a.o.accuracy) || compare(cost(a.o), cost(b.o)) || a.i - b.i)[0].i;
}

/** Accuracy, cost and time of the outcomes one way of routing got. */
function measure(outcomes: Outcome[]): StrategyResult {
  return {
    accuracy: mean(outcomes.map((o) => o.score)),
    costUsd: orNull(known(outcomes.map((o) => o.costUsd)), mean),
    latencyMs: orNull(known(outcomes.map((o) => o.latencyMs)), median),
  };
}

const result = ({ accuracy, costUsd, latencyMs }: StrategyResult): StrategyResult => ({ accuracy, costUsd, latencyMs });

/** For the routes file, which people read: 0.9667 rather than 0.9666666666666667. */
const rounded = (r: StrategyResult): StrategyResult => ({
  accuracy: Number(r.accuracy.toFixed(4)),
  costUsd: r.costUsd === null ? null : Number(r.costUsd.toPrecision(4)),
  latencyMs: r.latencyMs === null ? null : Math.round(r.latencyMs),
});

interface Policy {
  /** Arm per kind, for the kinds with enough tasks. */
  arms: Map<string, number>;
  fallback: number;
  /** What each arm did on each kind, and over all kinds. */
  byKind: Map<string, Evidence[]>;
  overall: Evidence[];
}

/** Apply the rule to every kind and to all tasks together. */
function learnPolicy(rows: TaskRow[], armCount: number, prefer: Prefer, maxLoss: number): Policy {
  const evidence = (set: TaskRow[]): Evidence[] => Array.from({ length: armCount }, (_, a) => ({ tasks: set.length, ...measure(set.map((r) => r.outcomes[a])) }));
  const overall = evidence(rows);
  const arms = new Map<string, number>();
  const byKind = new Map<string, Evidence[]>();
  for (const [kind, set] of groupByKind(rows)) {
    const measured = evidence(set);
    byKind.set(kind, measured);
    if (set.length >= MIN_KIND_TASKS) arms.set(kind, choose(measured, prefer, maxLoss));
  }
  return { arms, fallback: choose(overall, prefer, maxLoss), byKind, overall };
}

function groupByKind(rows: TaskRow[]): Map<string, TaskRow[]> {
  const out = new Map<string, TaskRow[]>();
  for (const r of rows) {
    const set = out.get(r.kind);
    if (set) set.push(r);
    else out.set(r.kind, [r]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Held-out evaluation
// ---------------------------------------------------------------------------

interface HeldOut {
  /** The arm each task was sent to. */
  sent: number[];
  recognised: { share: number; right: number | null };
}

/**
 * How routing by kind does on prompts it has not seen: learn the classifier and the policy without
 * a tenth of the tasks, send those where their text is classified, and look up what that target did.
 * A prompt taken for the wrong kind is therefore part of the result.
 */
function holdOut(rows: TaskRow[], armCount: number, prefer: Prefer, maxLoss: number, seed: number): HeldOut {
  // The same prompt twice stays on one side of the split, or its copy would give the answer away.
  const byText = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const same = byText.get(r.text);
    if (same) same.push(i);
    else byText.set(r.text, [i]);
  });
  const groups = [...byText.values()];
  const folds = stratifiedFolds(groups.map((g) => rows[g[0]].kind), rows.length < LEAVE_ONE_OUT_BELOW ? groups.length : FOLDS, deriveSeed(seed, "learn-folds"));
  const trainer = new ClassifierTrainer(rows);
  const sent = new Array<number>(rows.length);
  let recognised = 0;
  let right = 0;
  for (const fold of folds) {
    const held = new Set(fold.flatMap((g) => groups[g]));
    const rest = rows.map((_, i) => i).filter((i) => !held.has(i));
    const classifier = trainer.train(rest, deriveSeed(seed, "learn-thresholds"));
    const policy = learnPolicy(rest.map((i) => rows[i]), armCount, prefer, maxLoss);
    for (const i of held) {
      const { kind } = classify(classifier, rows[i].text);
      if (kind !== null) recognised++;
      if (kind === rows[i].kind) right++;
      sent[i] = (kind !== null ? policy.arms.get(kind) : undefined) ?? policy.fallback;
    }
  }
  return { sent, recognised: { share: recognised / rows.length, right: recognised ? right / recognised : null } };
}

type Interval = { value: number; lo: number; hi: number };

/** Routing by kind on held-out tasks, and how much more accurate it was than two of the single targets. */
interface Trial {
  result: StrategyResult;
  recognised: HeldOut["recognised"];
  overAlone: Interval;
  overBest: Interval;
  /** The difference with the most accurate target is above this with SURE confidence. */
  atLeast: number;
}

function tryByKind(rows: TaskRow[], overall: Evidence[], alone: number, best: number, prefer: Prefer, maxLoss: number, seed: number): Trial {
  const { sent, recognised } = holdOut(rows, overall.length, prefer, maxLoss, seed);
  const outcomes = rows.map((r, i) => r.outcomes[sent[i]]);
  const result = measure(outcomes);
  // Averaging only the known costs would make a mix look cheap because one of its targets hides its price.
  if (sent.some((a) => overall[a].costUsd === null)) result.costUsd = null;
  const over = (arm: number, alpha = 0.05): Interval => {
    const d = pairedBootstrapMeanDiff(
      outcomes.map((o) => o.score),
      rows.map((r) => r.outcomes[arm].score),
      { iterations: 2000, alpha, seed: deriveSeed(seed, "learn-difference") },
    );
    return { value: d.estimate, lo: d.lo, hi: d.hi };
  };
  // The lower end of an interval that leaves out 20% on each side is what 80% confidence is about.
  return { result, recognised, overAlone: over(alone), overBest: over(best), atLeast: over(best, 2 * (1 - SURE)).lo };
}

/**
 * Whether splitting by kind beats `alone`, the one target the rule would otherwise pick for everything.
 * It has to be worth the extra moving parts: clearly cheaper or faster with the loss of accuracy very
 * likely within the limit ("unsure" when only that last part fails), or so much more accurate that
 * chance does not explain it.
 */
function paysOff({ result: byKind, overAlone, atLeast }: Trial, alone: StrategyResult, bestAccuracy: number, prefer: Prefer, maxLoss: number): "yes" | "no" | "unsure" {
  if (overAlone.lo > 0 && (prefer === "accuracy" || byKind.accuracy > alone.accuracy + maxLoss)) return "yes";
  if (prefer === "accuracy" || byKind.accuracy < bestAccuracy - maxLoss - 1e-9) return "no";
  const [now, before] = prefer === "cost" ? [byKind.costUsd, alone.costUsd] : [byKind.latencyMs, alone.latencyMs];
  if (now === null || before === null || now > before * (1 - MIN_SAVING)) return "no";
  return atLeast >= -maxLoss - 1e-9 ? "yes" : "unsure";
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const pct = (x: number) => formatPercent(x);
const points = (x: number) => `${(Math.abs(x) * 100).toFixed(1)} points`;

/** "83.2% right at $0.00186 per answer", with the typical time when speed is what matters. */
function scored(r: StrategyResult, prefer: Prefer): string {
  return `${pct(r.accuracy)} right${prices(r, prefer)}${r.costUsd === null ? "" : " per answer"}`;
}

function prices(r: StrategyResult, prefer: Prefer): string {
  const time = prefer === "speed" && r.latencyMs !== null ? ` in a typical ${formatMs(r.latencyMs)}` : "";
  return `${time}${r.costUsd === null ? "" : ` at ${formatUsd(r.costUsd)}`}`;
}

/** "cost 49% less", "cost 11× less", "cost 30% more" or "cost about the same"; null when a cost is unknown. */
function costChange(a: StrategyResult, b: StrategyResult, verb: "cost" | "costs"): string | null {
  if (a.costUsd === null || b.costUsd === null || b.costUsd <= 0) return null;
  if (a.costUsd <= 0) return `${verb} nothing`;
  const ratio = a.costUsd / b.costUsd;
  if (Math.abs(ratio - 1) < 0.05) return `${verb} about the same`;
  if (ratio <= 0.2) return `${verb} ${Math.round(1 / ratio)}× less`;
  if (ratio >= 5) return `${verb} ${Math.round(ratio)}× as much`;
  return `${verb} ${Math.round(Math.abs(ratio - 1) * 100)}% ${ratio < 1 ? "less" : "more"}`;
}

function timeChange(a: StrategyResult, b: StrategyResult, verb: "take" | "takes"): string | null {
  if (a.latencyMs === null || b.latencyMs === null || b.latencyMs <= 0) return null;
  const ratio = a.latencyMs / b.latencyMs;
  if (Math.abs(ratio - 1) < 0.05) return `${verb} about as long`;
  return `${verb} ${Math.round(Math.abs(ratio - 1) * 100)}% ${ratio < 1 ? "less" : "more"} time`;
}

/** A loss is named from one point on; a gain only when chance does not explain it. */
function accuracyChange(d: Interval): string | null {
  if (d.value <= -0.01) return `${points(d.value)} less accurate`;
  return d.value >= 0.01 && d.lo > 0 ? `${points(d.value)} more accurate` : null;
}

/** What a 95% interval on the difference in accuracy says. */
function rangeSentence(tasks: number, d: Interval, than: string): string {
  if (d.lo === d.hi) return `On the ${tasks} tasks measured, the routes scored the same as ${than} on every one.`;
  const side = (x: number) => (x < 0 ? "lower" : "higher");
  const range =
    d.lo < 0 === d.hi < 0
      ? `${(Math.min(Math.abs(d.lo), Math.abs(d.hi)) * 100).toFixed(1)} and ${points(Math.max(Math.abs(d.lo), Math.abs(d.hi)))} ${side(d.lo)}`
      : `${points(d.lo)} ${side(d.lo)} and ${points(d.hi)} ${side(d.hi)}`;
  return `Measured on ${tasks} tasks, so the accuracy of the routes is likely between ${range} than that of ${than}.`;
}

// ---------------------------------------------------------------------------
// Learning
// ---------------------------------------------------------------------------

/** Learn routes from a run. Throws LearnError when the run cannot support them. */
export function learnRoutes(run: BenchRun, opts: LearnOptions = {}): LearnResult {
  const prefer = opts.prefer ?? "cost";
  const maxLoss = opts.maxLoss ?? DEFAULT_MAX_LOSS;
  if (!(maxLoss >= 0 && maxLoss <= 1)) throw new LearnError("maxLoss is a share of answers from 0 to 1: 0.02 allows losing 2 points of accuracy.");
  const seed = opts.seed ?? run.config?.seed ?? 1;
  const notes: string[] = [];
  const { arms, rows, builtInOnly } = readRun(run, opts.texts, notes);

  const targets: NamedTarget[] = arms.map((a) => ({ to: formatTarget(a), label: a.label || formatTarget(a) }));
  const policy = learnPolicy(rows, arms.length, prefer, maxLoss);
  const { overall } = policy;
  const mostAccurate = choose(overall, "accuracy", 0);
  const alone = policy.fallback;

  const kindSets = groupByKind(rows);
  const canSplit = kindSets.size > 1 && policy.arms.size > 0 && new Set(rows.map((r) => r.text)).size > 1;
  const trial = canSplit ? tryByKind(rows, overall, alone, mostAccurate, prefer, maxLoss, seed) : null;
  const worth = trial ? paysOff(trial, overall[alone], overall[mostAccurate].accuracy, prefer, maxLoss) : "no";
  const split = worth === "yes" ? trial : null;

  const route = (arm: number, evidence: Evidence[]): Route => {
    const others = targets.map((_, i) => i).filter((i) => i !== arm);
    // Another router first: a model that fails because its router is down fails on that router's other models too.
    const elsewhere = (i: number) => (arms[i].providerId === arms[arm].providerId ? 1 : 0);
    others.sort((a, b) => elsewhere(a) - elsewhere(b) || evidence[b].accuracy - evidence[a].accuracy || a - b);
    return { to: targets[arm].to, fallbacks: others.slice(0, MAX_FALLBACKS).map((i) => targets[i].to), evidence: { tasks: evidence[arm].tasks, ...rounded(evidence[arm]) } };
  };

  const kinds: KindReport[] = [];
  const routes: [string, Route][] = [];
  for (const [kind, set] of [...kindSets].sort((a, b) => b[1].length - a[1].length)) {
    const own = policy.arms.get(kind);
    const arm = own ?? alone;
    const evidence = policy.byKind.get(kind)!;
    const top = choose(evidence, "accuracy", 0);
    const best = evidence[arm].accuracy >= evidence[top].accuracy ? arm : top;
    kinds.push({ kind, tasks: set.length, ...targets[arm], routed: own !== undefined, evidence: evidence[arm], best: { ...targets[best], ...evidence[best] } });
    if (own !== undefined) routes.push([kind, route(arm, evidence)]);
  }

  const single = (arm: number): Single => ({ ...targets[arm], ...result(overall[arm]) });
  const singles = targets.map((_, i) => single(i)).sort((a, b) => b.accuracy - a.accuracy);
  const verdict = split
    ? splitVerdict(rows.length, split, single(alone), single(mostAccurate), prefer)
    : singleVerdict(rows.length, trial, worth === "unsure", [...policy.arms.values()].every((a) => a === alone), single(alone), single(mostAccurate), prefer, maxLoss);

  if (split && split.recognised.right !== null) {
    notes.unshift(`${formatPercent(split.recognised.share, 0)} of the held-out prompts were recognised, and ${formatPercent(split.recognised.right, 0)} of those as the right kind. The rest go to the default route, ${targets[alone].label}.`);
  }
  // The same held-out answers chose the strategy and score it, so the score of a split leans high.
  if (split) notes.push("Routing by kind was chosen for how it did on these held-out prompts, so expect a little less than these numbers, and check it on prompts from a new run.");
  const small = kinds.filter((k) => !k.routed).map((k) => k.kind);
  if (split && small.length) notes.push(`${listed(small)} ${small.length === 1 ? "has" : "have"} fewer than ${MIN_KIND_TASKS} tasks, so ${small.length === 1 ? "its" : "their"} prompts go to the default route.`);
  if (kindSets.size === 1 && !builtInOnly) notes.push('Every task is the same kind. Give your tasks a "category", such as "support" or "sql", to see whether each kind should go to its own target.');
  const unpriced = targets.filter((_, i) => overall[i].costUsd === null).map((t) => t.label);
  if (prefer === "cost" && unpriced.length) {
    notes.push(
      unpriced.length === arms.length
        ? "No target reported a cost, so these routes go by accuracy alone."
        : `The cost of ${listed(unpriced)} is not known, so ${unpriced.length === 1 ? "it counts" : "they count"} as the most expensive.`,
    );
  }
  if (rows.length < FEW_TASKS) notes.push(`${rows.length} tasks is not many: treat this as a first guess, and learn again with 50 or more.`);
  if (arms.some((a) => getProviderSpec(a.providerId)?.simulated)) notes.push("Practice routers make up their answers, so routes to them are only for trying this out.");
  else if (split && builtInOnly) notes.push("These kinds come from the built-in tasks. Prompts that look different go to the default route, so learn from your own prompts (--tasks) to route your own traffic.");

  return {
    routes: {
      version: 1,
      createdAt: new Date().toISOString(),
      default: route(alone, overall),
      // fromEntries makes own fields, so a kind called "__proto__" is a kind like any other.
      routes: split ? Object.fromEntries(routes) : {},
      learned: {
        runId: run.id,
        runName: run.name,
        tasks: rows.length,
        prefer,
        maxLoss,
        strategy: split ? "by-kind" : "single",
        heldOut: rounded(split ? split.result : overall[alone]),
        best: { to: targets[mostAccurate].to, ...rounded(overall[mostAccurate]) },
      },
      ...(split ? { classifier: new ClassifierTrainer(rows).train(undefined, deriveSeed(seed, "learn-thresholds")) } : {}),
    },
    report: {
      runId: run.id,
      runName: run.name,
      tasks: rows.length,
      prefer,
      maxLoss,
      strategy: split ? "by-kind" : "single",
      kinds,
      byKind: trial && trial.result,
      singles,
      recognised: trial && trial.recognised,
      difference: trial && trial.overBest,
      verdict,
      notes,
    },
  };
}

type Single = NamedTarget & StrategyResult;

function splitVerdict(tasks: number, { result: byKind, overAlone, overBest }: Trial, alone: Single, best: Single, prefer: Prefer): string[] {
  const accuracy = accuracyChange(overAlone);
  const change = prefer === "speed" ? timeChange(byKind, alone, "take") : costChange(byKind, alone, "cost");
  const so = !change ? `are ${accuracy ?? "about as accurate"}` : accuracy ? `${change} and are ${accuracy}` : `${change} for about the same accuracy`;
  return [
    `Routing by kind of task got ${scored(byKind, prefer)} on prompts it had not seen.`,
    `Always using ${alone.label} gets ${pct(alone.accuracy)}${prices(alone, prefer)}, so the routes ${so}.`,
    ...(best.to === alone.to ? [] : [`${best.label} is the most accurate single target: ${pct(best.accuracy)}${prices(best, prefer)}.`]),
    rangeSentence(tasks, overBest, best.label),
  ];
}

/** `everywhere`: every kind of task would go to `alone` anyway. */
function singleVerdict(tasks: number, trial: Trial | null, unsure: boolean, everywhere: boolean, alone: Single, best: Single, prefer: Prefer, maxLoss: number): string[] {
  const out = [`Use ${alone.label} for everything: ${scored(alone, prefer)}.`];
  if (best.to !== alone.to) {
    const change = prefer === "speed" ? timeChange(best, alone, "takes") : costChange(best, alone, "costs");
    out.push(`${best.label} is ${points(best.accuracy - alone.accuracy)} more accurate${change ? ` but ${change}` : ""}.`);
  }
  if (!trial) return out;
  if (everywhere) return [...out, "It is also the right choice for each kind of task on its own, so there is nothing to gain from routing by kind."];
  const byKind = trial.result;
  const got = `on prompts it had not seen it got ${scored(byKind, prefer)}`;
  if (byKind.accuracy - alone.accuracy >= 0.01 && (prefer === "accuracy" || byKind.accuracy - alone.accuracy > maxLoss)) {
    return [...out, `Routing by kind of task may be more accurate, but ${tasks} tasks cannot show it: ${got}. Learn again from a run with more tasks to find out.`];
  }
  const change = prefer === "speed" ? timeChange(byKind, alone, "takes") : costChange(byKind, alone, "costs");
  if (unsure) {
    return [...out, `Routing by kind of task looks promising, but ${tasks} tasks are too few to be sure it stays within ${points(maxLoss)} of ${best.label}: ${got}${change ? `, which ${change}` : ""}. Learn again from a run with more tasks to find out.`];
  }
  const why =
    prefer === "accuracy"
      ? "which is not more accurate"
      : byKind.accuracy < best.accuracy - maxLoss - 1e-9
        ? `${points(best.accuracy - byKind.accuracy)} less accurate than ${best.label}`
        : change && `which ${/less( time)?$/.test(change) ? change.replace(" ", " only ") : change}`;
  return [...out, `Routing by kind of task did not pay off: ${got}${why ? `, ${why}` : ""}.`];
}
