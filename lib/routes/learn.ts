import { getTask } from "@/lib/bench/suites";
import type { BenchArm, BenchRun } from "@/lib/bench/types";
import { formatMs, formatPercent, formatUsd } from "@/lib/client/format";
import { getProviderSpec } from "@/lib/providers/registry";
import { deriveSeed, mean, median, pairedBootstrapMeanDiff, quantile } from "@/lib/stats";
import { ClassifierTrainer, classify, promptFolds } from "./classify";
import { formatTarget } from "./targets";
import { kindOf, promptText } from "./text";
import { MIN_TASKS, type Evidence, type Prefer, type Route, type RoutesFile, type StrategyResult } from "./types";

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

/** A kind with fewer tasks, or with one prompt only, gets no route of its own. */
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
/**
 * A call counts for at most this many times what is typical, or for what this share of the calls stay below if that is
 * more, so that those that hung do not decide which arm is faster, and those of a model that is often slow still count.
 */
const SLOW_CALL = 3;
const SLOW_SHARE = 0.85;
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
  /** False when the kind has too few tasks or prompts for a route of its own, so its prompts go to the default. */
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
  /** Routing by kind, measured on tasks held out while learning; null when there is one kind, or none with enough tasks for a route. */
  byKind: StrategyResult | null;
  /** Always using one target, most accurate first. */
  singles: (NamedTarget & StrategyResult)[];
  /** Share of held-out prompts whose kind was recognised, and the share of those that were right. */
  recognised: { share: number; right: number | null } | null;
  /** Accuracy of routing by kind minus the most accurate single target's, with a 95% interval (0.01 = 1 point). */
  difference: { value: number; lo: number; hi: number } | null;
  /**
   * Sentences for a person, the answer first. When split, the second says how the routes compare with one router
   * or model for everything, which is what the dashboard leads with.
   */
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
  /** The time of every repetition that succeeded. */
  latencies: number[];
}

interface TaskRow {
  kind: string;
  text: string;
  /** One outcome per arm, in the order of the arms. */
  outcomes: Outcome[];
}

const known = (xs: (number | null | undefined)[]) => xs.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
const orNull = (xs: number[], f: (xs: number[]) => number) => (xs.length ? f(xs) : null);
/** `a` as a share of `b`; null when either is unknown or `b` is nothing. */
const ratioOf = (a: number | null, b: number | null) => (a === null || b === null || b <= 0 ? null : a / b);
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
      `Routes need at least two routers or models to choose between, and ${arms.length ? `only ${arms[0].label}` : "none"} answered. Run the benchmark with more, such as --routers openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5.`,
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
      return { score: mean(c.score), costUsd: orNull(c.cost, mean), latencies: c.latency };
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
    // Over every repetition, like the typical response time in the report on the run.
    latencyMs: orNull(outcomes.flatMap((o) => o.latencies), median),
  };
}

/** The most accurate one, and `chosen` when it is just as accurate, so that it is not compared with its equal. */
function mostAccurate(options: Candidate[], chosen: number): number {
  const top = choose(options, "accuracy", 0);
  return options[chosen].accuracy >= options[top].accuracy - 1e-9 ? chosen : top;
}

const result = ({ accuracy, costUsd, latencyMs }: StrategyResult): StrategyResult => ({ accuracy, costUsd, latencyMs });

/** For the routes file, which people read: 0.9667 rather than 0.9666666666666667. */
const rounded = (r: StrategyResult): StrategyResult => ({
  accuracy: Number(r.accuracy.toFixed(4)),
  costUsd: r.costUsd === null ? null : Number(r.costUsd.toPrecision(4)),
  latencyMs: r.latencyMs === null ? null : Math.round(r.latencyMs),
});

interface Policy {
  /** Arm per kind, for the kinds that can have a route. */
  arms: Map<string, number>;
  fallback: number;
  /** What each arm did on each kind, and over all kinds. */
  byKind: Map<string, Evidence[]>;
  overall: Evidence[];
}

/**
 * The kinds that can have a route of their own: with enough tasks, and with two prompts at least,
 * because a single one cannot be learned from and held out. Decided once from all tasks, so that the
 * held-out test tries every route the file gets.
 */
function routableKinds(rows: TaskRow[]): Set<string> {
  const enough = [...groupByKind(rows)].filter(([, set]) => set.length >= MIN_KIND_TASKS && new Set(set.map((r) => r.text)).size > 1);
  return new Set(enough.map(([kind]) => kind));
}

/** Apply the rule to every kind and to all tasks together. */
function learnPolicy(rows: TaskRow[], routable: Set<string>, armCount: number, prefer: Prefer, maxLoss: number): Policy {
  const evidence = (set: TaskRow[]): Evidence[] => Array.from({ length: armCount }, (_, a) => ({ tasks: set.length, ...measure(set.map((r) => r.outcomes[a])) }));
  const overall = evidence(rows);
  const arms = new Map<string, number>();
  const byKind = new Map<string, Evidence[]>();
  for (const [kind, set] of groupByKind(rows)) {
    const measured = evidence(set);
    byKind.set(kind, measured);
    if (routable.has(kind)) arms.set(kind, choose(measured, prefer, maxLoss));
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
function holdOut(rows: TaskRow[], routable: Set<string>, armCount: number, prefer: Prefer, maxLoss: number, seed: number): HeldOut {
  const folds = promptFolds(rows, rows.length < LEAVE_ONE_OUT_BELOW ? rows.length : FOLDS, deriveSeed(seed, "learn-folds"));
  const trainer = new ClassifierTrainer(rows);
  const sent = new Array<number>(rows.length);
  let recognised = 0;
  let right = 0;
  for (const fold of folds) {
    const held = new Set(fold);
    const rest = rows.map((_, i) => i).filter((i) => !held.has(i));
    const classifier = trainer.train(rest, deriveSeed(seed, "learn-thresholds"));
    const policy = learnPolicy(rest.map((i) => rows[i]), routable, armCount, prefer, maxLoss);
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
  /**
   * Its cost as a share of what the one target for everything costs, or its time when speed is preferred;
   * null when a cost is unknown or there is nothing to save. The time is the mean per task: the median of a
   * mix jumps from one target's to the other's, so it does not say how much time is saved.
   */
  ratio: number | null;
  /** With a preference for speed: chance is an unlikely reason for the time saved. */
  quicker: boolean;
  /** The arms without a known cost among the one for everything and those that were sent tasks. */
  unpriced: number[];
  overAlone: Interval;
  overBest: Interval;
  /** The difference with the most accurate target is above this with SURE confidence. */
  atLeast: number;
}

/** The time that sending each task to its own arm takes, as a share of what `alone` takes, over the tasks both answered. */
function timeSaved(rows: TaskRow[], sent: number[], alone: number, seed: number): { ratio: number | null; sure: boolean } {
  const secondSlowest = rows[0].outcomes.map((_, arm) => rows.flatMap((r) => r.outcomes[arm].latencies).sort((a, b) => b - a)[1] ?? Infinity);
  const cap = (latencies: number[], arm: number) => Math.min(Math.max(SLOW_CALL * median(latencies), quantile(latencies, SLOW_SHARE)), secondSlowest[arm]);
  const caps = new Map([...groupByKind(rows)].map(([kind, set]) => [kind, rows[0].outcomes.map((_, arm) => cap(set.flatMap((r) => r.outcomes[arm].latencies), arm))]));
  const time = (row: TaskRow, arm: number) => mean(row.outcomes[arm].latencies.map((ms) => Math.min(ms, caps.get(row.kind)![arm])));
  const timed = rows.map((row, i) => ({ row, arm: sent[i] })).filter(({ row, arm }) => row.outcomes[arm].latencies.length && row.outcomes[alone].latencies.length);
  if (!timed.length) return { ratio: null, sure: false };
  const [split, single] = [timed.map(({ row, arm }) => time(row, arm)), timed.map(({ row }) => time(row, alone))];
  // The upper end of an interval that leaves out 5% on each side.
  const { hi } = pairedBootstrapMeanDiff(split, single, { iterations: 2000, alpha: 0.1, seed: deriveSeed(seed, "learn-time") });
  return { ratio: ratioOf(mean(split), mean(single)), sure: hi < 0 };
}

function tryByKind(rows: TaskRow[], routable: Set<string>, overall: Evidence[], alone: number, best: number, prefer: Prefer, maxLoss: number, seed: number): Trial {
  const { sent, recognised } = holdOut(rows, routable, overall.length, prefer, maxLoss, seed);
  const outcomes = rows.map((r, i) => r.outcomes[sent[i]]);
  const result = measure(outcomes);
  // Averaging only the known costs would make a mix look cheap because one of its targets hides its price.
  if (sent.some((a) => overall[a].costUsd === null)) result.costUsd = null;
  const time = prefer === "speed" ? timeSaved(rows, sent, alone, seed) : null;
  const ratio = time ? time.ratio : ratioOf(result.costUsd, overall[alone].costUsd);
  const over = (arm: number, alpha = 0.05): Interval => {
    const d = pairedBootstrapMeanDiff(
      outcomes.map((o) => o.score),
      rows.map((r) => r.outcomes[arm].score),
      { iterations: 2000, alpha, seed: deriveSeed(seed, "learn-difference") },
    );
    return { value: d.estimate, lo: d.lo, hi: d.hi };
  };
  // The lower end of an interval that leaves out 20% on each side is what 80% confidence is about.
  const unpriced = [...new Set([alone, ...sent])].filter((a) => overall[a].costUsd === null);
  return { result, recognised, ratio, quicker: time?.sure ?? true, unpriced, overAlone: over(alone), overBest: over(best), atLeast: over(best, 2 * (1 - SURE)).lo };
}

/**
 * Whether splitting by kind beats `alone`, the one target the rule would otherwise pick for everything.
 * It has to be worth the extra moving parts: clearly cheaper or faster with the loss of accuracy very
 * likely within the limit, and a saving in time that is not chance ("unsure" when only one of these last
 * two is missing), or so much more accurate that chance does not explain it.
 */
function paysOff({ result: byKind, ratio, quicker, overAlone, atLeast }: Trial, alone: StrategyResult, bestAccuracy: number, prefer: Prefer, maxLoss: number): "yes" | "no" | "unsure" {
  if (overAlone.lo > 0 && (prefer === "accuracy" || byKind.accuracy > alone.accuracy + maxLoss)) return "yes";
  if (prefer === "accuracy" || byKind.accuracy < bestAccuracy - maxLoss - 1e-9) return "no";
  if (ratio === null || ratio > 1 - MIN_SAVING + 1e-9) return "no";
  return atLeast >= -maxLoss - 1e-9 && quicker ? "yes" : "unsure";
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

/** "cost 49% less", "cost 11× less", "cost 30% more" or "cost about the same". */
function costChange(ratio: number | null, verb: "cost" | "costs"): string | null {
  if (ratio === null) return null;
  if (ratio <= 0) return `${verb} nothing`;
  if (Math.abs(ratio - 1) < 0.05) return `${verb} about the same`;
  if (ratio <= 0.2) return `${verb} ${Math.round(1 / ratio)}× less`;
  if (ratio >= 5) return `${verb} ${Math.round(ratio)}× as much`;
  return `${verb} ${Math.round(Math.abs(ratio - 1) * 100)}% ${ratio < 1 ? "less" : "more"}`;
}

function timeChange(ratio: number | null, verb: "take" | "takes" | "typically takes"): string | null {
  if (ratio === null) return null;
  if (Math.abs(ratio - 1) < 0.05) return `${verb} about as long`;
  return `${verb} ${Math.round(Math.abs(ratio - 1) * 100)}% ${ratio < 1 ? "less" : "more"} time`;
}

/** What routing by kind changes about the cost, or about the time when speed is preferred. */
function savingOf({ ratio }: Trial, prefer: Prefer, s: "" | "s"): string | null {
  if (prefer !== "speed") return costChange(ratio, `cost${s}`);
  const time = timeChange(ratio, `take${s}`);
  return time && `${time} on average`;
}

/** Rounded the way `points` shows it: to a tenth of a point. */
const shown = (x: number) => Math.round(x * 1000) / 1000;

/** A loss is named from one point on, a gain only when chance does not explain it, and a small gain only when accuracy is what matters. */
function accuracyChange(d: Interval, prefer: Prefer): string | null {
  if (d.value <= -0.01) return `${points(d.value)} less accurate`;
  return shown(d.value) >= (prefer === "accuracy" ? 0.001 : 0.01) && d.lo > 0 ? `${points(d.value)} more accurate` : null;
}

/** What a 95% interval on the difference in accuracy says. */
function rangeSentence(tasks: number, d: Interval, than: string): string {
  if (d.lo === 0 && d.hi === 0) return `On the ${tasks} tasks measured, the routes scored the same as ${than} on every one.`;
  const [lo, hi] = [shown(d.lo), shown(d.hi)];
  // An end that is shown as 0.0 is on the side of the other one.
  const oneSide = (near: number, far: number, side: string) => `${(Math.abs(near) * 100).toFixed(1)} and ${points(far)} ${side}`;
  const range = lo >= 0 ? oneSide(lo, hi, "higher") : hi <= 0 ? oneSide(hi, lo, "lower") : `${points(lo)} lower and ${points(hi)} higher`;
  return `Measured on ${tasks} tasks, so the accuracy of the routes is likely between ${range} than that of ${than}.`;
}

// ---------------------------------------------------------------------------
// Learning
// ---------------------------------------------------------------------------

/** Learn routes from a run. Throws LearnError when the run cannot support them. */
export function learnRoutes(run: BenchRun, opts: LearnOptions = {}): LearnResult {
  const prefer = opts.prefer ?? "cost";
  const maxLoss = opts.maxLoss ?? DEFAULT_MAX_LOSS;
  if (!(maxLoss >= 0 && maxLoss <= 1)) throw new LearnError("maxLoss must be a share of answers from 0 to 1. For example, 0.02 allows losing 2 points of accuracy.");
  const seed = opts.seed ?? run.config?.seed ?? 1;
  const notes: string[] = [];
  const { arms, rows, builtInOnly } = readRun(run, opts.texts, notes);

  const targets: NamedTarget[] = arms.map((a) => ({ to: formatTarget(a), label: a.label || formatTarget(a) }));
  const routable = routableKinds(rows);
  const policy = learnPolicy(rows, routable, arms.length, prefer, maxLoss);
  const { overall } = policy;
  const alone = policy.fallback;
  const best = mostAccurate(overall, alone);

  const kindSets = groupByKind(rows);
  const trial = kindSets.size > 1 && routable.size > 0 ? tryByKind(rows, routable, overall, alone, best, prefer, maxLoss, seed) : null;
  const worth = trial ? paysOff(trial, overall[alone], overall[best].accuracy, prefer, maxLoss) : "no";
  const everywhere = [...policy.arms.values()].every((a) => a === alone);
  const split = worth === "yes" && !everywhere ? trial : null;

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
    const top = mostAccurate(evidence, arm);
    kinds.push({ kind, tasks: set.length, ...targets[arm], routed: own !== undefined, evidence: evidence[arm], best: { ...targets[top], ...evidence[top] } });
    if (own !== undefined) routes.push([kind, route(arm, evidence)]);
  }

  const single = (arm: number): Single => ({ ...targets[arm], ...result(overall[arm]) });
  const singles = targets.map((_, i) => single(i)).sort((a, b) => b.accuracy - a.accuracy);
  const unpriced = targets.filter((_, i) => overall[i].costUsd === null).map((t) => t.label);
  const verdict = split
    ? splitVerdict(rows.length, split, single(alone), single(best), prefer)
    : singleVerdict({ tasks: rows.length, trial, unsure: worth === "unsure", everywhere, kinds, unpriced: (trial?.unpriced ?? []).map((a) => targets[a].label), alone: single(alone), best: single(best), prefer, maxLoss });

  if (split && split.recognised.right !== null) {
    notes.unshift(`Routing by kind recognised ${formatPercent(split.recognised.share, 0)} of the prompts it had not seen, and ${formatPercent(split.recognised.right, 0)} of those as the right kind. A prompt that is not recognised goes to the default route, ${targets[alone].label}.`);
  }
  // The same held-out answers chose the strategy and score it, so the score of a split leans high.
  if (split) notes.push("Routing by kind was chosen for how it did on the prompts of this run, so expect a little less than these numbers, and check it on prompts from a new run.");
  const unrouted = (why: string, set: KindReport[]) => {
    const [has, its] = set.length === 1 ? ["has", "its"] : ["have", "their"];
    if (set.length) notes.push(`${listed(set.map((k) => k.kind))} ${has} ${why}, so ${split ? `${its} prompts go to the default route` : `a route of ${its} own was not tried`}.`);
  };
  if (trial) {
    unrouted(`fewer than ${MIN_KIND_TASKS} tasks`, kinds.filter((k) => !k.routed && k.tasks < MIN_KIND_TASKS));
    unrouted("only copies of one prompt", kinds.filter((k) => !k.routed && k.tasks >= MIN_KIND_TASKS));
  }
  if (kindSets.size === 1 && !builtInOnly) notes.push('Every task is the same kind. Give your tasks a "category", such as "support" or "sql", to see whether each kind should go to its own router or model.');
  if (prefer === "cost" && unpriced.length) {
    notes.push(
      unpriced.length === arms.length
        ? "No router or model reported a cost, so these routes go by accuracy alone."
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
        best: { to: targets[best].to, ...rounded(overall[best]) },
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

function splitVerdict(tasks: number, trial: Trial, alone: Single, best: Single, prefer: Prefer): string[] {
  const accuracy = accuracyChange(trial.overAlone, prefer);
  const change = savingOf(trial, prefer, "");
  const so = !change ? `are ${accuracy ?? "about as accurate"}` : accuracy ? `${change} and are ${accuracy}` : `${change} for about the same accuracy`;
  // The time shown is the typical one and the saving is on the mean, so one does not follow from the other.
  const joined = prefer === "speed" && change ? ", and" : ", so";
  return [
    `Routing by kind of task got ${scored(trial.result, prefer)} on prompts it had not seen.`,
    `Always using ${alone.label} gets ${pct(alone.accuracy)}${prices(alone, prefer)}${joined} the routes ${so}.`,
    ...(best.to === alone.to ? [] : [`${best.label} is the most accurate single router or model: ${pct(best.accuracy)}${prices(best, prefer)}.`]),
    rangeSentence(tasks, trial.overBest, best.label),
  ];
}

interface SingleCase {
  tasks: number;
  trial: Trial | null;
  /** Routing by kind saves enough, but may lose too much accuracy. */
  unsure: boolean;
  /** Every kind that can have a route would go to `alone` anyway. */
  everywhere: boolean;
  kinds: KindReport[];
  /** Whose unknown cost makes the saving unknown. */
  unpriced: string[];
  alone: Single;
  best: Single;
  prefer: Prefer;
  maxLoss: number;
}

function singleVerdict({ tasks, trial, unsure, everywhere, kinds, unpriced, alone, best, prefer, maxLoss }: SingleCase): string[] {
  const out = [`Use ${alone.label} for everything: ${scored(alone, prefer)}.`];
  const behind = shown(best.accuracy - alone.accuracy);
  if (behind > 0) {
    // The rule went by the typical times, so this does too.
    const change = prefer === "speed" ? timeChange(ratioOf(best.latencyMs, alone.latencyMs), "typically takes") : costChange(ratioOf(best.costUsd, alone.costUsd), "costs");
    out.push(`${best.label} is ${points(behind)} more accurate${change ? ` but ${change}` : ""}.`);
  }
  if (!trial) {
    // A single kind has a note of its own.
    if (kinds.length < 2) return out;
    return [...out, `Routing by kind of task was not tried, because no kind has the ${MIN_KIND_TASKS} tasks and 2 different prompts that a route of its own needs. Use broader categories or more tasks.`];
  }
  if (everywhere) {
    const each = kinds.every((k) => k.routed) ? "each kind of task on its own" : "each kind of task with enough tasks to check";
    return [...out, `It is also the right choice for ${each}, so there is nothing to gain from routing by kind.`];
  }
  const byKind = trial.result;
  const got = `on prompts it had not seen it got ${scored(byKind, prefer)}`;
  const gain = byKind.accuracy - alone.accuracy;
  if (gain >= 0.01 && (prefer === "accuracy" || gain > maxLoss)) {
    return [...out, `Routing by kind of task may be more accurate, but ${tasks} tasks cannot show it: ${got}. Learn again from a run with more tasks to find out.`];
  }
  const failed = (why: string | null) => [...out, `Routing by kind of task did not pay off: ${got}${why ? `, ${why}` : ""}.`];
  if (prefer === "accuracy") return failed(`which is not ${gain > 1e-9 ? "clearly " : ""}more accurate`);
  if (byKind.accuracy < best.accuracy - maxLoss - 1e-9) return failed(`${points(best.accuracy - byKind.accuracy)} less accurate than ${best.label}`);
  if (prefer === "cost" && alone.costUsd === 0) return [...out, `Routing by kind of task has nothing to save, because ${alone.label} already costs nothing: ${got}.`];
  if (prefer === "cost" && trial.ratio === null) {
    return [...out, `Whether routing by kind of task saves anything cannot be told, because the cost of ${listed(unpriced)} is not known: ${got}.`];
  }
  const change = savingOf(trial, prefer, "s");
  if (unsure) {
    const what = trial.atLeast < -maxLoss - 1e-9 ? `it stays within ${points(maxLoss)} of ${best.label}` : "that it saves time";
    return [...out, `Routing by kind of task looks promising, but ${tasks} tasks are too few to be sure ${what}: ${got}${change ? `, which ${change}` : ""}. Learn again from a run with more tasks to find out.`];
  }
  return failed(change && `which ${/ less\b/.test(change) ? change.replace(" ", " only ") : change}`);
}
