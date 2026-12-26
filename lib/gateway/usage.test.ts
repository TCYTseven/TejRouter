import { describe, expect, it } from "vitest";
import type { FailedAttempt, TrafficRecord } from "./types";
import { summarizeUsage } from "./usage";

const MINI = "openrouter=openai/gpt-4o-mini";
const SONNET = "openrouter=anthropic/claude-sonnet-4.5";

let n = 0;
function record(over: Partial<TrafficRecord> = {}): TrafficRecord {
  return {
    id: `r${++n}`,
    at: 1_000 + n,
    asked: "auto",
    kind: "code",
    reason: "recognised",
    target: MINI,
    servedModel: "openai/gpt-4o-mini",
    ok: true,
    status: 200,
    stream: false,
    latencyMs: 1000,
    firstTokenMs: null,
    promptTokens: 100,
    completionTokens: 10,
    costUsd: 0.01,
    costSource: "reported",
    failed: [],
    ...over,
  };
}
const failure = (target: string, status: number | null = 503): FailedAttempt => ({ target, status, error: "failed", latencyMs: 5 });
const none = { target: null, servedModel: null, ok: false, promptTokens: null, completionTokens: null, costUsd: null, costSource: null } as const;

describe("summarizeUsage", () => {
  it("is all zeros and nulls without records", () => {
    const u = summarizeUsage([]);
    expect(u).toMatchObject({ requests: 0, answered: 0, from: null, to: null, medianLatencyMs: null, medianFirstTokenMs: null, byKind: [], byTarget: [], reference: null });
    expect(u.cost).toEqual({ knownUsd: null, listPriceEstimateUsd: 0, estimatedRequests: 0, unknownRequests: 0 });
  });

  it("puts every request in exactly one outcome", () => {
    const u = summarizeUsage([
      record(),
      record({ failed: [failure(SONNET)] }),
      record({ ok: false, cancelled: true, status: 499 }),
      record({ ...none, status: 400 }),
      record({ ...none, status: 402 }),
      record({ ok: false, error: "connection reset" }),
      record({ ...none, status: 502, failed: [failure(MINI), failure(SONNET)] }),
      record({ ...none, status: 429, failed: [failure(MINI, 429)] }),
    ]);
    expect(u).toMatchObject({ requests: 8, answered: 2, cancelled: 1, rejected: 2, brokenOff: 1, unanswered: 2, rescued: 1 });
    expect(u.answered + u.cancelled + u.rejected + u.brokenOff + u.unanswered).toBe(u.requests);
  });

  it("keeps estimated and unknown costs apart from reported ones", () => {
    const { cost } = summarizeUsage([
      record({ costUsd: 0.1 }),
      record({ costUsd: 0.2, costSource: "estimated" }),
      record({ costUsd: null, costSource: null }),
      record({ costUsd: null, costSource: null, ok: false, cancelled: true }),
      record({ costUsd: null, costSource: null, ok: false }),
      record({ ...none, status: 502 }),
      record({ ...none, status: 402 }),
    ]);
    expect(cost).toEqual({ knownUsd: expect.closeTo(0.3, 12), listPriceEstimateUsd: 0.2, estimatedRequests: 1, unknownRequests: 3 });
  });

  it("says the cost is unknown rather than zero, and that a free request cost zero", () => {
    expect(summarizeUsage([record({ costUsd: null, costSource: null })]).cost).toMatchObject({ knownUsd: null, unknownRequests: 1 });
    expect(summarizeUsage([record({ costUsd: 0 })]).cost).toMatchObject({ knownUsd: 0, unknownRequests: 0 });
  });

  it("counts money spent on cancelled requests but keeps their time out of the median", () => {
    const u = summarizeUsage([record({ latencyMs: 100 }), record({ latencyMs: 300 }), record({ latencyMs: 9999, ok: false, cancelled: true, costUsd: 0.5 })]);
    expect(u.medianLatencyMs).toBe(200);
    expect(u.cost.knownUsd).toBeCloseTo(0.52, 12);
  });

  it("takes time to first token from streaming requests only", () => {
    const u = summarizeUsage([record({ stream: true, firstTokenMs: 50 }), record({ stream: true, firstTokenMs: null }), record({ firstTokenMs: 900 })]);
    expect(u.medianFirstTokenMs).toBe(50);
  });

  it("splits by kind, whatever the kinds are called", () => {
    const kinds = ["__proto__", "constructor", "__proto__", null, "facturación 🧾"];
    const u = summarizeUsage(kinds.map((kind) => record({ kind })));
    expect(u.byKind.map((k) => [k.kind, k.requests])).toEqual([["__proto__", 2], ["constructor", 1], [null, 1], ["facturación 🧾", 1]]);
    expect(u.byKind[0].cost.knownUsd).toBeCloseTo(0.02, 12);
  });

  it("splits by target, with the failures of each, also of one that never answered", () => {
    const u = summarizeUsage([
      record({ failed: [failure("ramp", 429), failure(SONNET)] }),
      record({ failed: [failure("ramp", 429)] }),
      record({ target: SONNET, costUsd: 0.4 }),
      record({ ...none, status: 502, failed: [failure(MINI)] }),
    ]);
    expect(u.byTarget.map((t) => [t.target, t.requests, t.answered, t.failures])).toEqual([[MINI, 2, 2, 1], [SONNET, 1, 1, 1], ["ramp", 0, 0, 2]]);
    expect(u.byTarget[2]).toMatchObject({ cost: { knownUsd: null, unknownRequests: 0 }, medianLatencyMs: null });
  });

  it("does not charge a target with the time of the ones that failed before it", () => {
    const slow = { ...failure(SONNET, null), latencyMs: 120_000 };
    const u = summarizeUsage([record({ latencyMs: 120_400, failed: [slow] }), record({ latencyMs: 120_700, failed: [slow, { ...failure("ramp"), latencyMs: 200 }] }), record({ kind: "sql", target: SONNET, latencyMs: 900 })]);
    expect(u.byTarget.map((t) => [t.target, t.medianLatencyMs])).toEqual([[MINI, 450], [SONNET, 900], ["ramp", null]]);
    // The caller did wait for all of it.
    expect(u.byKind.map((k) => [k.kind, k.medianLatencyMs])).toEqual([["code", 120_550], ["sql", 900]]);
    expect(u.medianLatencyMs).toBe(120_400);
  });

  it("counts requests without token counts instead of treating them as zero tokens", () => {
    const u = summarizeUsage([record(), record({ promptTokens: null, completionTokens: null })]);
    expect(u).toMatchObject({ promptTokens: 100, completionTokens: 10, tokensUnknown: 1 });
  });

  describe("reference", () => {
    it("prices the same tokens at the model's list price, over comparable requests only", () => {
      const u = summarizeUsage(
        [
          record({ promptTokens: 1_000_000, completionTokens: 100_000, costUsd: 0.21 }),
          record({ promptTokens: 1_000_000, completionTokens: 0, costUsd: 0.15, costSource: "estimated" }),
          record({ costUsd: null, costSource: null }),
          record({ promptTokens: null }),
          record({ ...none, status: 502 }),
        ],
        { reference: SONNET },
      );
      // Sonnet lists at $3 in and $15 out per million tokens.
      expect(u.reference).toEqual({
        target: SONNET,
        model: "anthropic/claude-sonnet-4.5",
        requests: 2,
        leftOut: 2,
        listPriceEstimateUsd: expect.closeTo(3 + 1.5 + 3, 9),
        served: { knownUsd: expect.closeTo(0.36, 12), listPriceEstimateUsd: 0.15, estimatedRequests: 1, unknownRequests: 0 },
      });
    });

    it("is null when the model has no list price, and has no amounts when nothing can be compared", () => {
      expect(summarizeUsage([record()], { reference: "openrouter=acme/unheard-of" }).reference).toBeNull();
      expect(summarizeUsage([record()], { reference: "openrouter" }).reference).toBeNull();
      expect(summarizeUsage([record({ promptTokens: null })], { reference: SONNET }).reference).toMatchObject({
        requests: 0,
        leftOut: 1,
        listPriceEstimateUsd: null,
        served: { knownUsd: null },
      });
    });
  });
});
