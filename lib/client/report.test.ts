import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeArms } from "@/lib/bench/arms";
import { runBench } from "@/lib/bench/runner";
import { SUITES } from "@/lib/bench/suites";
import type { BenchRun } from "@/lib/bench/types";
import { learnRoutes } from "@/lib/routes/learn";

async function practiceRun(targets: { providerId: string; model?: string }[]): Promise<BenchRun> {
  const suiteIds = SUITES.slice(0, 2).map((s) => s.id);
  return runBench({ suiteIds, arms: normalizeArms(targets), repetitions: 1, concurrency: 32, seed: 1, maxTasksPerSuite: 8 }, () => {});
}

/** Runs the real worker module in this thread, with every message copied as a browser would. */
class InlineWorker {
  static posted: { task: string }[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  private scope: { onmessage?: (e: { data: unknown }) => void; postMessage: (m: unknown) => void } = {
    postMessage: (m) => this.onmessage?.({ data: structuredClone(m) }),
  };
  private ready: Promise<unknown>;
  constructor() {
    vi.stubGlobal("self", this.scope);
    this.ready = import("./analyze.worker");
  }
  postMessage(m: { task: string }) {
    InlineWorker.posted.push(m);
    const data = structuredClone(m);
    void this.ready.then(() => this.scope.onmessage!({ data }));
  }
  terminate() {}
}

class CrashingWorker extends InlineWorker {
  postMessage() {
    queueMicrotask(() => this.onerror?.({ message: "boom" }));
  }
}

const undated = (r: ReturnType<typeof learnRoutes>) => ({ ...r, routes: { ...r.routes, createdAt: "" } });

describe("learnInBrowser and analyzeInBrowser", () => {
  let both: BenchRun;
  let alone: BenchRun;
  beforeEach(async () => {
    vi.resetModules();
    InlineWorker.posted = [];
    vi.stubGlobal("window", globalThis);
    both = await practiceRun([{ providerId: "sim-greedy" }, { providerId: "sim-oracle" }]);
    alone = await practiceRun([{ providerId: "sim-greedy" }]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("learns in the worker, once per run and preference, and gets what the command line gets", async () => {
    vi.stubGlobal("Worker", InlineWorker);
    const { learnInBrowser } = await import("./report");
    const [cost, again, speed] = await Promise.all([learnInBrowser(both, "cost"), learnInBrowser(both, "cost"), learnInBrowser(both, "speed")]);
    expect(undated(cost)).toEqual(undated(learnRoutes(both, { prefer: "cost" })));
    expect(undated(speed)).toEqual(undated(learnRoutes(both, { prefer: "speed" })));
    expect(again).toBe(cost);
    expect(InlineWorker.posted.map((m) => m.task)).toEqual(["learn", "learn"]);
  });

  it("keeps the message and the name of a LearnError across the worker", async () => {
    vi.stubGlobal("Worker", InlineWorker);
    const { learnInBrowser } = await import("./report");
    let message = "";
    try {
      learnRoutes(alone, { prefer: "cost" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    await expect(learnInBrowser(alone, "cost")).rejects.toMatchObject({ name: "LearnError", message });
  });

  it("still analyzes in the worker, next to a learning job", async () => {
    vi.stubGlobal("Worker", InlineWorker);
    const { analyzeInBrowser, learnInBrowser } = await import("./report");
    const [analysis, routes] = await Promise.all([analyzeInBrowser(both, { bootstrapIterations: 50 }), learnInBrowser(both, "cost")]);
    expect(analysis).toMatchObject({ engine: "worker", report: { meta: { runId: both.id, nArms: 2 } } });
    expect(routes.report.runId).toBe(both.id);
  });

  it("falls back to the main thread when the worker crashes or there is none", async () => {
    vi.stubGlobal("Worker", CrashingWorker);
    const crashed = await import("./report");
    expect(undated(await crashed.learnInBrowser(both, "cost"))).toEqual(undated(learnRoutes(both, { prefer: "cost" })));
    expect((await crashed.analyzeInBrowser(both, { bootstrapIterations: 50 })).engine).toBe("main-thread");

    vi.resetModules();
    vi.stubGlobal("Worker", undefined);
    const none = await import("./report");
    await expect(none.learnInBrowser(alone, "cost")).rejects.toMatchObject({ name: "LearnError" });
  });
});
