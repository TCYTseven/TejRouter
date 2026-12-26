import type { AnalyzeOptions, RunReport } from "@/lib/analysis/types";
import type { BenchRun } from "@/lib/bench/types";
import type { LearnResult } from "@/lib/routes/learn";
import type { Prefer } from "@/lib/routes/types";
import type { WorkerJob } from "./analyze.worker";
import { loadLocalRun, saveLocalRun } from "./local-runs";

/**
 * Browser-side loading and analysis for the run report (app/(app)/runs/[id]).
 *
 * - fetchBenchRun: GET /api/runs/[id], falling back to this browser's copy
 *   (lib/client/local-runs.ts), with a typed 404 when neither has it.
 * - analyzeInBrowser: runs lib/analysis in a Web Worker (one shared worker, requests
 *   matched by id, stale requests superseded). If the worker cannot be created or
 *   crashes, falls back to the main thread with a lighter bootstrap (400 resamples)
 *   loaded on demand so the analysis code stays out of the page bundle.
 * - learnInBrowser: learns routes from a run in the same worker, with the same
 *   main-thread fallback, and remembers the result per run and preference.
 */

export class RunNotFoundError extends Error {
  constructor(id: string) {
    super(`Run "${id}" was not found.`);
    this.name = "RunNotFoundError";
  }
}

export async function fetchBenchRun(id: string, signal?: AbortSignal): Promise<BenchRun> {
  let res: Response;
  try {
    res = await fetch(`/api/runs/${encodeURIComponent(id)}`, { signal, cache: "no-store" });
  } catch (e) {
    const local = signal?.aborted ? null : loadLocalRun(id);
    if (local) return local;
    throw e;
  }
  if (!res.ok) {
    const local = loadLocalRun(id);
    if (local) return local;
  }
  if (res.status === 404) throw new RunNotFoundError(id);
  if (!res.ok) {
    let msg = `Could not load run (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) msg = body.error;
    } catch {
      /* not JSON */
    }
    throw new Error(msg);
  }
  const run = (await res.json()) as BenchRun;
  saveLocalRun(run);
  return run;
}

export interface AnalysisResult {
  report: RunReport;
  /** Where the analysis ran. */
  engine: "worker" | "main-thread";
  ms: number;
}

/** Bootstrap resamples used when the worker is unavailable (keeps the UI responsive). */
export const MAIN_THREAD_BOOTSTRAP = 400;

/** A finished job: the analysis or the learned routes, and how long it took. */
interface Done {
  value: unknown;
  ms: number;
}
type Pending = { resolve: (r: Done) => void; reject: (e: Error) => void };

let worker: Worker | null = null;
let workerBroken = false;
let nextId = 1;
const pending = new Map<number, Pending>();

function failAll(err: Error) {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

function getWorker(): Worker | null {
  if (workerBroken || typeof window === "undefined" || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./analyze.worker.ts", import.meta.url), { type: "module", name: "tejrouter-analyze" });
  } catch {
    workerBroken = true;
    return null;
  }
  worker.onmessage = (e: MessageEvent<({ id: number; ok: true } & Done) | { id: number; ok: false; name: string; error: string }>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.ok) p.resolve(e.data);
    else p.reject(Object.assign(new Error(e.data.error || "Analysis failed"), { name: e.data.name }));
  };
  worker.onerror = (e) => {
    e.preventDefault?.();
    workerBroken = true;
    worker?.terminate();
    worker = null;
    failAll(new WorkerUnavailableError(e.message || "Analysis worker crashed"));
  };
  return worker;
}

class WorkerUnavailableError extends Error {}

async function analyzeOnMainThread(run: BenchRun, options: AnalyzeOptions): Promise<AnalysisResult> {
  const { analyzeRun } = await import("@/lib/analysis/analyze");
  // Yield a frame so the skeleton paints before the synchronous work.
  await new Promise((r) => setTimeout(r, 16));
  const t0 = performance.now();
  const report = analyzeRun(run, {
    ...options,
    bootstrapIterations: Math.min(options.bootstrapIterations ?? MAIN_THREAD_BOOTSTRAP, MAIN_THREAD_BOOTSTRAP),
  });
  return { report, engine: "main-thread", ms: performance.now() - t0 };
}

/** Run a job in the worker, or `fallback` on the main thread when there is no working worker. */
async function offMainThread<T>(job: WorkerJob, done: (d: Done) => T, fallback: () => Promise<T>): Promise<T> {
  const w = getWorker();
  if (!w) return fallback();
  const id = nextId++;
  try {
    return done(
      await new Promise<Done>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          w.postMessage({ id, ...job });
        } catch (err) {
          pending.delete(id);
          reject(new WorkerUnavailableError(err instanceof Error ? err.message : String(err)));
        }
      }),
    );
  } catch (err) {
    if (err instanceof WorkerUnavailableError) {
      workerBroken = true;
      return fallback();
    }
    throw err;
  }
}

/** Analyze a run off the main thread when possible. */
export function analyzeInBrowser(run: BenchRun, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
  return offMainThread(
    { task: "analyze", run, options },
    ({ value, ms }) => ({ report: value as RunReport, engine: "worker", ms }),
    () => analyzeOnMainThread(run, options),
  );
}

const learned = new WeakMap<BenchRun, Map<Prefer, Promise<LearnResult>>>();

/**
 * Learn routes from a run off the main thread when possible. Rejects with an error named
 * "LearnError" when the run cannot support any, and its message says what to do about it.
 */
export function learnInBrowser(run: BenchRun, prefer: Prefer): Promise<LearnResult> {
  let byPrefer = learned.get(run);
  if (!byPrefer) learned.set(run, (byPrefer = new Map()));
  let result = byPrefer.get(prefer);
  if (!result) {
    result = offMainThread(
      { task: "learn", run, options: { prefer } },
      ({ value }) => value as LearnResult,
      async () => {
        const { learnRoutes } = await import("@/lib/routes/learn");
        await new Promise((r) => setTimeout(r, 16));
        return learnRoutes(run, { prefer });
      },
    );
    byPrefer.set(prefer, result);
  }
  return result;
}

/** Save a JSON value as a file download. */
export function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
