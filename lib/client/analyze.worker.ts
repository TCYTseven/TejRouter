/// <reference lib="webworker" />
/**
 * Web Worker that keeps the slow work on a run off the main thread: the full
 * statistical analysis (lib/analysis) and learning routes (lib/routes).
 * Created by lib/client/report.ts with
 *   new Worker(new URL("./analyze.worker.ts", import.meta.url))
 * Protocol: in  { id, task: "analyze", run, options: AnalyzeOptions }
 *               { id, task: "learn", run, options: LearnOptions }
 *           out { id, ok: true, value: RunReport | LearnResult, ms } | { id, ok: false, name, error }
 */
import { analyzeRun } from "@/lib/analysis/analyze";
import type { AnalyzeOptions } from "@/lib/analysis/types";
import type { BenchRun } from "@/lib/bench/types";
import { learnRoutes, type LearnOptions } from "@/lib/routes/learn";

export type WorkerJob = { run: BenchRun } & ({ task: "analyze"; options: AnalyzeOptions } | { task: "learn"; options: LearnOptions });

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<WorkerJob & { id: number }>) => {
  const { id, ...job } = e.data;
  const t0 = performance.now();
  try {
    const value = job.task === "learn" ? learnRoutes(job.run, job.options) : analyzeRun(job.run, job.options);
    ctx.postMessage({ id, ok: true, value, ms: performance.now() - t0 });
  } catch (err) {
    // An error loses its class on the way out; the name is what tells a LearnError from a bug.
    ctx.postMessage({ id, ok: false, name: err instanceof Error ? err.name : "Error", error: err instanceof Error ? err.message : String(err) });
  }
};
