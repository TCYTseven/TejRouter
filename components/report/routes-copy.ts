import { CUSTOM_SUITE_ID } from "@/lib/bench/custom";
import type { BenchRun } from "@/lib/bench/types";
import { getProviderSpec } from "@/lib/providers/registry";
import type { KindReport, LearnResult } from "@/lib/routes/learn";
import { formatTarget } from "@/lib/routes/targets";
import { MIN_TASKS, ROUTES_FILE, type Prefer } from "@/lib/routes/types";
import { ms, pct, usd } from "./format";

export const NPX = "npx github:TCYTseven/TejRouter";

/** The answer, with the name and the numbers, and then the rest of the verdict. */
export function routesVerdict({ report }: LearnResult): { lead: string; detail: string } {
  const [first, second, ...rest] = report.verdict;
  // When split, the second sentence has what is gained and over which router or model.
  if (report.strategy === "by-kind") return { lead: `Split by kind of task. ${second}`, detail: [first, ...rest].join(" ") };
  return { lead: first, detail: report.verdict.slice(1).join(" ") };
}

/** What a goal goes by, and how much accuracy it may give up for it. */
export function goalRule(prefer: Prefer, maxLoss: number): string {
  if (prefer === "accuracy") return "Accuracy picks the most accurate router or model, whatever it costs.";
  const points = Number((maxLoss * 100).toFixed(1));
  const [goal, picks] = prefer === "speed" ? ["Speed", "fastest"] : ["Cost", "cheapest"];
  return `${goal} picks the ${picks} router or model within ${points} point${points === 1 ? "" : "s"} of the most accurate one.`;
}

/** One name per run and goal: a browser saves a second file of the same name as "name (1).json", and `serve` would follow the first. */
export function routesFileName({ report }: LearnResult): string {
  return ROUTES_FILE.replace(/json$/, `${report.runId}-${report.prefer}.json`);
}

/** The part of a LearnError that says what is wrong. What to do about it is written for the command line; the panel has its own advice. */
export function whyNot(message: string): string {
  return /^.*?\.(?=\s+[A-Z])/.exec(message)?.[0] ?? message;
}

/** What the most accurate one got on a kind, as "95% at $0.0023"; null when the route already goes there. */
export function bestText({ to, best }: KindReport, prefer: Prefer): string | null {
  if (best.to === to) return null;
  const price = prefer === "speed" ? best.latencyMs !== null && ` in ${ms(best.latencyMs)}` : best.costUsd !== null && ` at ${usd(best.costUsd)}`;
  return `${pct(best.accuracy, 0)}${price || ""}`;
}

/** Whether the routes file carries words from the user's own prompts (the built-in tasks are public). */
export function holdsPrompts({ routes }: LearnResult, tasks: { prompt?: string }[]): boolean {
  return Boolean(routes.classifier) && tasks.some((t) => t.prompt);
}

const TOP = 12;

/** The short version of the table: the largest kinds with a route of their own, and the ones without in a single row. */
export function foldKinds(kinds: KindReport[]): { shown: KindReport[]; others: { kinds: number; tasks: number } | null } {
  const few = kinds.filter((k) => !k.routed);
  const shown = kinds.filter((k) => k.routed).slice(0, TOP);
  if (few.length < 2) return { shown: [...shown, ...few], others: null };
  return { shown, others: { kinds: few.length, tasks: few.reduce((n, k) => n + k.tasks, 0) } };
}

/** Added to a run of one router or model, so that there are two to compare. */
const EXAMPLES = ["openrouter=openai/gpt-4o-mini", "openrouter=anthropic/claude-sonnet-4.5"];

/** Model names come from the saved run, so anything the shell could act on is quoted. */
const shellArg = (s: string) => (/^[\w./:=,@+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/**
 * What to run when a run on your own tasks gives no routes. Null for the built-in tasks: the
 * Benchmark page can run those again, but it cannot load your own.
 */
export function ownTasksFix(run: BenchRun): { text: string; command: string } | null {
  const own = run.tasks.filter((t) => t.suiteId === CUSTOM_SUITE_ID);
  if (!own.length) return null;
  const known = run.arms.filter((a) => getProviderSpec(a.providerId));
  const answered = known.filter((a) => run.samples.some((s) => s.armId === a.id && s.result?.ok));
  const sent = new Set(run.samples.map((s) => `${s.armId}\n${s.taskId}`));
  const shared = run.tasks.filter((t) => answered.every((a) => sent.has(`${a.id}\n${t.id}`)));

  if (answered.length >= 2 && shared.length >= MIN_TASKS && own.some((t) => !t.prompt)) {
    return {
      text: "The prompts are still in your tasks file. Run this in the folder that holds data/runs, with the name of that file in place of prompts.jsonl. It calls no router, so it costs nothing.",
      command: `${NPX} learn ${run.id} --tasks prompts.jsonl`,
    };
  }
  // One practice router alone is no use next to a real model: it makes up its answers.
  const routers = (known.length < 2 ? known.filter((a) => !getProviderSpec(a.providerId)?.simulated) : known).map(formatTarget);
  for (const example of EXAMPLES) if (routers.length < 2 && !routers.includes(example)) routers.push(example);
  return {
    text:
      answered.length < 2
        ? "Run your tasks again from the command line, with your file in place of prompts.jsonl and at least two routers or models you have a key for."
        : `Run at least ${MIN_TASKS} of your tasks to the end from the command line, with your file in place of prompts.jsonl.`,
    command: `${NPX} bench --tasks prompts.jsonl --routers ${shellArg(routers.join(","))}`,
  };
}
