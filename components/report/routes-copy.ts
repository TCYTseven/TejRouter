import type { KindReport, LearnResult } from "@/lib/routes/learn";
import type { Prefer } from "@/lib/routes/types";
import { ms, pct, usd } from "./format";

/** The answer in one sentence, before the numbers. `router`: the single winner picks a model per prompt. */
export function routesLead({ report }: LearnResult, router: boolean): string {
  if (report.strategy === "by-kind") return "On this run, splitting by kind of task paid off.";
  return `On this run, use one ${router ? "router" : "model"} for everything.`;
}

/** The part of a LearnError that says what is wrong. What to do about it is written for the command line; the panel has a button. */
export function whyNot(message: string): string {
  return /^.*?\.(?=\s+[A-Z])/.exec(message)?.[0] ?? message;
}

/** What the most accurate target got on a kind, as "95% at $0.0023"; null when the route already goes there. */
export function bestText({ to, best }: KindReport, prefer: Prefer): string | null {
  if (best.to === to) return null;
  const price = prefer === "speed" ? best.latencyMs !== null && ` in ${ms(best.latencyMs)}` : best.costUsd !== null && ` at ${usd(best.costUsd)}`;
  return `${pct(best.accuracy, 0)}${price || ""}`;
}

/** Whether the routes file carries words from the user's own prompts (the built-in tasks are public). */
export function holdsPrompts({ routes }: LearnResult, tasks: { prompt?: string }[]): boolean {
  return Boolean(routes.classifier) && tasks.some((t) => t.prompt);
}
