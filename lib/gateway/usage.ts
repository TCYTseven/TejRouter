import { lookupPrice } from "@/lib/pricing";
import { finiteOnly, median, sum } from "@/lib/stats/descriptive";
import type { TrafficRecord } from "./types";

/**
 * What logged traffic cost and how it went, for `tejrouter usage`. Costs that no router
 * reported and no list price covers are counted, never guessed or taken as zero.
 */

/** Spending over a set of requests. */
export interface CostSum {
  /**
   * Known spending in USD: what routers reported plus `listPriceEstimateUsd`. Null when no request
   * has a cost. Too low when `unknownRequests` is above 0, so say so next to it.
   */
  knownUsd: number | null;
  /** The part of `knownUsd` that is an estimate from list prices, because the router reported no cost. */
  listPriceEstimateUsd: number;
  /** Requests behind `listPriceEstimateUsd`. */
  estimatedRequests: number;
  /** Requests that may have been charged for but have no cost at all: not in `knownUsd`. */
  unknownRequests: number;
}

/** Numbers over one set of requests: everything, one kind, or one target. */
export interface UsageTotals {
  /** Every request in the set, whatever became of it. */
  requests: number;
  /** Requests that got a complete reply. */
  answered: number;
  /** Tokens in and out, over the requests that report them. */
  promptTokens: number;
  completionTokens: number;
  /** Answered requests without token counts, so missing from the two sums above. */
  tokensUnknown: number;
  cost: CostSum;
  /** Median time to the complete reply over answered requests, failed attempts before it included. Null when none was answered. */
  medianLatencyMs: number | null;
}

export interface KindUsage extends UsageTotals {
  /** Null for requests whose kind was not recognised or that named their target. */
  kind: string | null;
}

export interface TargetUsage extends UsageTotals {
  /** As written in the routes, such as "openrouter=openai/gpt-4o-mini". `requests` counts those it replied to. */
  target: string;
  /** Times it was tried or considered and could not answer, so the next target was tried. */
  failures: number;
  /** Median time this target took to reply in full, without the attempts at others before it. */
  medianLatencyMs: number | null;
}

/** The logged tokens priced as if one model had served them all. */
export interface ReferenceEstimate {
  /** The target asked for, and the model whose list price was used. */
  target: string;
  model: string;
  /** Requests compared: those with token counts and a known cost. The two costs below cover only these. */
  requests: number;
  /** Requests a router replied to that could not be compared. */
  leftOut: number;
  /**
   * An estimate, not a bill: the same token counts at the model's list price. The model would have
   * written replies of its own length, and discounts such as cached prompts are not in it. Null
   * when there was nothing to compare.
   */
  listPriceEstimateUsd: number | null;
  /** Cost of the same requests as they were served. */
  served: CostSum;
}

/** Every request is in exactly one of answered, cancelled, rejected, brokenOff and unanswered. */
export interface UsageReport extends UsageTotals {
  /** Time of the first and the last request, or null without any. */
  from: number | null;
  to: number | null;
  /** The caller hung up before the reply was complete. */
  cancelled: number;
  /** Turned down with a 4xx because of the request: not valid, an unknown model or kind, or over the spend limit. */
  rejected: number;
  /** The reply started and then failed part way. */
  brokenOff: number;
  /** Every target failed, so the caller got an error. */
  unanswered: number;
  /** Answered by a later target after an earlier one could not: errors the caller never saw. */
  rescued: number;
  /** Median time to the first token over answered streaming requests, or null without any. */
  medianFirstTokenMs: number | null;
  /** Most requests first. */
  byKind: KindUsage[];
  /** Most requests first, targets that only ever failed included. */
  byTarget: TargetUsage[];
  /** Null when no reference was given or its model has no list price (see lib/pricing.ts). */
  reference: ReferenceEstimate | null;
}

type Outcome = "answered" | "cancelled" | "rejected" | "brokenOff" | "unanswered";

function outcomeOf(r: TrafficRecord): Outcome {
  if (r.cancelled) return "cancelled";
  if (r.ok) return "answered";
  // 429 is the one 4xx that means "every target failed": all of them were rate limited.
  if (r.status >= 400 && r.status < 500 && r.status !== 429) return "rejected";
  return r.target === null ? "unanswered" : "brokenOff";
}

const medianOrNull = (xs: (number | null)[]): number | null => {
  const known = finiteOnly(xs);
  return known.length ? median(known) : null;
};

function costOf(records: TrafficRecord[]): CostSum {
  const known = records.filter((r) => Number.isFinite(r.costUsd));
  const estimated = known.filter((r) => r.costSource !== "reported");
  return {
    knownUsd: known.length ? sum(known.map((r) => r.costUsd!)) : null,
    listPriceEstimateUsd: sum(estimated.map((r) => r.costUsd!)),
    estimatedRequests: estimated.length,
    // A request turned down or failed everywhere costs nothing. One that broke off or was cancelled may have.
    unknownRequests: records.filter((r) => !Number.isFinite(r.costUsd) && !["rejected", "unanswered"].includes(outcomeOf(r))).length,
  };
}

function totalsOf(records: TrafficRecord[]): UsageTotals {
  const answered = records.filter((r) => outcomeOf(r) === "answered");
  return {
    requests: records.length,
    answered: answered.length,
    promptTokens: sum(finiteOnly(records.map((r) => r.promptTokens))),
    completionTokens: sum(finiteOnly(records.map((r) => r.completionTokens))),
    tokensUnknown: answered.filter((r) => !hasTokens(r)).length,
    cost: costOf(records),
    medianLatencyMs: medianOrNull(answered.map((r) => r.latencyMs)),
  };
}

/** The time the target that answered took, of all the time the caller waited. */
const ownLatency = (r: TrafficRecord) => Math.max(0, r.latencyMs - sum(finiteOnly(r.failed.map((f) => f.latencyMs))));

const hasTokens = (r: TrafficRecord) => Number.isFinite(r.promptTokens) && Number.isFinite(r.completionTokens);

function groupBy<K>(records: TrafficRecord[], keyOf: (r: TrafficRecord) => K): Map<K, TrafficRecord[]> {
  const groups = new Map<K, TrafficRecord[]>();
  for (const r of records) {
    const key = keyOf(r);
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  return groups;
}

function estimateReference(records: TrafficRecord[], target: string): ReferenceEstimate | null {
  const model = target.slice(target.indexOf("=") + 1).trim();
  const price = lookupPrice(model);
  if (!price) return null;
  const replied = records.filter((r) => r.target !== null && outcomeOf(r) !== "rejected");
  const compared = replied.filter((r) => hasTokens(r) && Number.isFinite(r.costUsd));
  return {
    target,
    model,
    requests: compared.length,
    leftOut: replied.length - compared.length,
    listPriceEstimateUsd: compared.length ? sum(compared.map((r) => (r.promptTokens! * price.input + r.completionTokens! * price.output) / 1e6)) : null,
    served: costOf(compared),
  };
}

/** `reference` is a target such as "openrouter=anthropic/claude-sonnet-4.5" to price the same tokens at. */
export function summarizeUsage(records: TrafficRecord[], opts: { reference?: string } = {}): UsageReport {
  const count = (o: Outcome) => records.filter((r) => outcomeOf(r) === o).length;
  const answered = records.filter((r) => outcomeOf(r) === "answered");

  const failures = new Map<string, number>();
  for (const r of records) for (const f of r.failed) failures.set(f.target, (failures.get(f.target) ?? 0) + 1);
  const byTarget = groupBy(records, (r) => r.target);
  byTarget.delete(null);
  for (const target of failures.keys()) if (!byTarget.has(target)) byTarget.set(target, []);

  const times = records.map((r) => r.at);
  return {
    ...totalsOf(records),
    from: times.length ? times.reduce((a, b) => Math.min(a, b)) : null,
    to: times.length ? times.reduce((a, b) => Math.max(a, b)) : null,
    cancelled: count("cancelled"),
    rejected: count("rejected"),
    brokenOff: count("brokenOff"),
    unanswered: count("unanswered"),
    rescued: answered.filter((r) => r.failed.length > 0).length,
    medianFirstTokenMs: medianOrNull(answered.filter((r) => r.stream).map((r) => r.firstTokenMs)),
    byKind: [...groupBy(records, (r) => r.kind)]
      .map(([kind, group]) => ({ kind, ...totalsOf(group) }))
      .sort((a, b) => b.requests - a.requests),
    byTarget: [...byTarget]
      .map(([target, group]) => ({
        target: target!,
        ...totalsOf(group),
        medianLatencyMs: medianOrNull(group.filter((r) => outcomeOf(r) === "answered").map(ownLatency)),
        failures: failures.get(target!) ?? 0,
      }))
      .sort((a, b) => b.requests - a.requests || b.failures - a.failures),
    reference: opts.reference ? estimateReference(records, opts.reference) : null,
  };
}
