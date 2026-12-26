import { existsSync, promises as fs } from "node:fs";
import type { parseArgs } from "node:util";
import { listRuns, loadRun } from "@/lib/bench/store";
import type { BenchRun, BenchRunConfig } from "@/lib/bench/types";
import { isConfigured, providerStatuses, resolveProvider } from "@/lib/providers/server";

/** Options and helpers shared by the commands. */

export class UsageError extends Error {}

export const OPTIONS = {
  routers: { type: "string" },
  tasks: { type: "string" },
  suites: { type: "string" },
  preset: { type: "string" },
  reps: { type: "string" },
  "max-tasks": { type: "string" },
  seed: { type: "string" },
  concurrency: { type: "string" },
  "max-tokens": { type: "string" },
  temperature: { type: "string" },
  name: { type: "string" },
  "max-spend": { type: "string" },
  "dry-run": { type: "boolean" },
  baseline: { type: "string" },
  "max-drop": { type: "string" },
  "fail-under": { type: "string" },
  "max-cost-increase": { type: "string" },
  md: { type: "string" },
  out: { type: "string" },
  csv: { type: "string" },
  json: { type: "boolean" },
  limit: { type: "string" },
  routes: { type: "string" },
  prefer: { type: "string" },
  "max-loss": { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  timeout: { type: "string" },
  record: { type: "boolean" },
  days: { type: "string" },
  reference: { type: "string" },
  test: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

export type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

export const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function number(flags: Flags, name: keyof Flags & string, opts: { int?: boolean; min?: number } = {}): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (typeof raw !== "string" || !raw.trim() || !Number.isFinite(n) || (opts.int && !Number.isInteger(n)) || (opts.min != null && n < opts.min)) {
    throw new UsageError(`--${name} must be ${opts.int ? "a whole number" : "a number"}${opts.min != null ? ` of at least ${opts.min}` : ""}, got "${String(raw)}".`);
  }
  return n;
}

/** "80", "80%" and "0.8" all mean 80%. */
export function fraction(flags: Flags, name: "fail-under"): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  const n = Number(raw.trim().replace(/%$/, ""));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new UsageError(`--${name} must be a percentage from 0 to 100, got "${raw}".`);
  return n > 1 || raw.includes("%") ? n / 100 : n;
}

/** A drop is always in points: "1" is one point, not 100%, so a small limit is not read as a share. */
export function points(flags: Flags, name: "max-drop" | "max-loss"): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  const text = raw.trim().replace(/%$/, "");
  const n = Number(text);
  if (!text || !Number.isFinite(n) || n < 0 || n > 100) throw new UsageError(`--${name} must be a number of points from 0 to 100, got "${raw}".`);
  return n / 100;
}

export async function readTasks(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    throw new UsageError(`Could not read the tasks file ${file}.`);
  }
}

export async function resolveRun(ref: string): Promise<BenchRun> {
  if (ref === "latest") {
    const [newest] = await listRuns();
    if (!newest) throw new UsageError("There are no saved runs yet. Run `tejrouter bench` first.");
    ref = newest.id;
  }
  if (existsSync(ref)) {
    try {
      const run = JSON.parse(await fs.readFile(ref, "utf8")) as BenchRun;
      if (!Array.isArray(run.samples) || !Array.isArray(run.arms)) throw new Error("it has no arms or samples");
      return run;
    } catch (e) {
      throw new UsageError(`${ref} is not a saved run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const run = await loadRun(ref);
  if (!run) throw new UsageError(`No run "${ref}". Use "latest", an id from \`tejrouter runs\`, or a path to a run's JSON file.`);
  return run;
}

export function parseArms(flags: Flags): BenchRunConfig["arms"] {
  const statuses = providerStatuses();
  const ids = statuses.map((p) => p.id).join(", ");
  if (!flags.routers) {
    const real = statuses.filter((p) => p.configured && !p.simulated);
    const pick = real.length ? real : statuses.filter((p) => p.simulated);
    if (!real.length) console.error("No router has a key yet, so this run uses the two offline practice routers. Add keys to .env.local to test real ones.\n");
    return pick.map((p) => ({ providerId: p.id }));
  }
  return list(flags.routers).map((entry) => {
    const eq = entry.indexOf("=");
    const providerId = eq < 0 ? entry : entry.slice(0, eq).trim();
    const model = eq < 0 ? "" : entry.slice(eq + 1).trim();
    const r = resolveProvider(providerId);
    if (!r) throw new UsageError(`Unknown router "${providerId}". Routers: ${ids}.`);
    if (!isConfigured(r)) {
      const need = [!r.apiKey && r.spec.keyEnvs[0], !r.baseUrl && r.spec.baseUrlEnv].filter(Boolean).join(" and ");
      throw new UsageError(`${r.spec.name} is not set up: add ${need} to .env.local.`);
    }
    if (!model && !r.defaultModel) throw new UsageError(`${r.spec.name} has no default model: set ${r.spec.modelEnv} or use ${providerId}=<model>.`);
    return { providerId, ...(model ? { model } : {}) };
  });
}

export function colorOn(stream: NodeJS.WriteStream): boolean {
  return Boolean(stream.isTTY) && !process.env.NO_COLOR;
}
