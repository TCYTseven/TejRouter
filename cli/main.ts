import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { analyzeRun } from "@/lib/analysis";
import { compareRuns } from "@/lib/analysis/advanced";
import { parseTasksFile, TasksFileError } from "@/lib/bench/custom";
import { BenchConfigError, planRun, runBench } from "@/lib/bench/runner";
import { listRuns, saveRun } from "@/lib/bench/store";
import { SUITES } from "@/lib/bench/suites";
import { HARD_MIN_DIFFICULTY, type BenchRun, type BenchRunConfig, type BenchSuite } from "@/lib/bench/types";
import { callChat } from "@/lib/providers/client";
import { LearnError, MIN_TASKS, RoutesError, ROUTES_FILE } from "@/lib/routes";
import { getProviderSpec } from "@/lib/providers/registry";
import { providerStatuses } from "@/lib/providers/server";
import { ms, pct, usd } from "@/components/report/format";
import pkg from "../package.json";
import { renderCsv } from "./csv";
import { findMisses } from "./failures";
import { ENV_FILE, TASKS_FILE, init } from "./init";
import { learn } from "./learn";
import { renderMarkdown, renderText, style, textTable } from "./render";
import { UsageError, OPTIONS, colorOn, fraction, list, number, parseArms, points, readTasks, resolveRun, stopOnInterrupt, type Flags } from "./shared";
import { DEFAULT_PORT, MAX_TIMEOUT_S, route, serve } from "./serve";
import { checkGate, summarize, type Gate, type GateOptions } from "./summary";
import { collect, usage } from "./traffic";

/**
 * The tejrouter command. It runs the same engine, graders and statistics as the web app,
 * with keys from .env.local, prints a verdict instead of opening a dashboard, and can put the
 * result to work: learn routes from a run, then serve them.
 * Exit codes: 0 done, 1 a check failed or the run hit --max-spend, 2 the command or its input was wrong.
 */

const HELP = `tejrouter ${pkg.version}: benchmark LLM routers, then route with what you learned

Benchmark
  tejrouter init                    Write a starter prompts.jsonl and .env.local here
  tejrouter bench [options]         Run a benchmark and print which router to use
  tejrouter report [run]            Print the report for a saved run (default: latest)
  tejrouter compare <before> <now>  Compare two saved runs of the same routers
  tejrouter failures [run]          List the tasks each router got wrong (default: latest)
  tejrouter routers [--test]        List routers and whether each has a key
  tejrouter suites                  List the built-in task sets
  tejrouter runs                    List saved runs

Route
  tejrouter learn [run]             Write ${ROUTES_FILE}: the cheapest model that holds up for each kind of task
  tejrouter serve [options]         Start an OpenAI-compatible endpoint that follows the routes
  tejrouter route <prompt>          Show where a prompt would go and why, without sending it
  tejrouter usage                   What the traffic through serve cost, by kind of task and by model
  tejrouter collect                 Turn recorded traffic into a tasks file for bench

Bench options
  --routers <list>     Routers to compare, comma separated. Add =model to pin a model:
                       openrouter,openrouter=openai/gpt-4o-mini
                       Default: every router with a key, or the two offline practice routers
  --tasks <file>       Your own prompts and expected answers (JSONL or JSON, see README)
  --suites <list>      Built-in task sets to run (see: tejrouter suites)
  --preset <name>      quick (10 tasks per set), standard (all), thorough (all, 3 times),
                       hard (only the hardest). Default: quick, or standard with --tasks
  --reps <n>           Times each task is sent to each router
  --max-tasks <n>      Cap on tasks per set (0 for no cap)
  --seed <n>           Seed for task sampling and order
  --concurrency <n>    Calls in flight at once (default 8)
  --max-tokens <n>     Reply length limit (default 1024)
  --temperature <t>    Sampling temperature (default 0)
  --name <text>        Name for the run
  --max-spend <usd>    Stop the run once the routers have reported this much cost, e.g. 0.50
  --dry-run            Show the tasks, routers and number of calls, then stop without calling

Learn options
  --prefer <what>      cost (default), speed or accuracy
  --max-loss <points>  Accuracy to give up for a cheaper or faster model, at most (default 2)
  --tasks <file>       The tasks file, for runs saved before prompts were kept with them
  --out <file>         Where to write the routes (default ${ROUTES_FILE}).
                       Learned routes that change are kept in <file>.bak; a file written by
                       hand is never replaced

Serve options
  --routes <file>      Routes to follow (default ${ROUTES_FILE} when it exists)
  --routers <list>     No routes file: send everything to the first router and fail over to the rest
  --port <n>           Port (default ${DEFAULT_PORT})
  --host <address>     Address to listen on (default 127.0.0.1; others need TEJROUTER_SERVE_KEY)
  --timeout <seconds>  Move on when there is no first token within this time, or a gap this long
                       later in the stream. Without streaming, the whole reply has to arrive in
                       time (default 120, at most ${MAX_TIMEOUT_S})
  --max-spend <usd>    Refuse new requests once this session has cost this much. Those already
                       running still finish
  --record             Keep prompts and replies in the log, for collect

Usage and collect options
  --days <n>           How far back to look (default 30)
  --reference <router=model>
                       usage: compare the cost with this model's list price
                       collect: let this model write the expected answers
  --max-spend <usd>    collect: stop asking that model once it has cost this much
  --limit <n>          collect: tasks to keep (default 50)
  --out <file>         collect: where to write the tasks (default traffic.jsonl)

Checks (exit code 1 when one fails; work with bench, report and compare)
  --baseline <run>     Compare with an earlier run and fail on a clear accuracy drop
  --max-drop <points>  Also fail when accuracy fell by more than this many points
  --max-cost-increase <pct>
                       Also fail when cost per answer rose by more than this, e.g. 20
  --fail-under <pct>   Fail when any router's accuracy is below this, e.g. 80

Output
  --md <file>          Write the full report as Markdown
  --out <file>         Write the run (every call and answer) as JSON
  --csv <file>         Write one row per call (task, correct, model served, latency, cost, reply)
  --json               Print the result as JSON instead of text (every command that reports one)
  --limit <n>          failures: tasks to list per router (default 10, 0 for all)

A run is "latest", a run id from "tejrouter runs", or a path to a run's JSON file.
Keys are read from .env.local in the current directory (see .env.example).
In GitHub Actions the report is also added to the run's summary page.`;

const PRESETS: Record<string, { maxTasksPerSuite?: number; repetitions: number; minDifficulty?: number }> = {
  quick: { maxTasksPerSuite: 10, repetitions: 1 },
  standard: { repetitions: 1 },
  thorough: { repetitions: 3 },
  hard: { repetitions: 1, minDifficulty: HARD_MIN_DIFFICULTY },
};

/** Load .env.local, then .env, without overriding variables that are already set. */
function loadEnv() {
  for (const f of [".env.local", ".env"]) {
    if (!existsSync(f)) continue;
    try {
      process.loadEnvFile(f);
    } catch (e) {
      console.error(`Could not read ${f}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function gateOptions(flags: Flags, hasBaseline: boolean): GateOptions {
  // A cost can more than double, so this one is always read as a percentage: 150 is 150%.
  const rise = number(flags, "max-cost-increase", { min: 0 });
  for (const name of ["max-drop", "max-cost-increase"] as const) {
    if (flags[name] !== undefined && !hasBaseline) throw new UsageError(`--${name} compares with an earlier run, so it needs --baseline <run>.`);
  }
  return { failUnder: fraction(flags, "fail-under"), maxDrop: points(flags, "max-drop"), ...(rise != null ? { maxCostIncrease: rise / 100 } : {}) };
}

/** What `learn` makes of a run, or what it lacks. Null when there are not two routers or models to choose between. */
function afterRun(run: BenchRun): string | null {
  const answered = [...new Set(run.samples.filter((s) => s.result.ok).map((s) => s.armId))];
  if (answered.length < 2) return null;
  const sent = new Set(run.samples.map((s) => `${s.armId} ${s.taskId}`));
  const tasks = run.tasks.filter((t) => answered.every((arm) => sent.has(`${arm} ${t.id}`))).length;
  if (tasks >= MIN_TASKS) return "Next: `tejrouter learn` turns this run into routes your app can use.";
  return `To turn a run into routes your app can use, \`tejrouter learn\` needs at least ${MIN_TASKS} tasks, and this run has ${tasks}.`;
}

/** Analyse a run, apply the checks, print and write the outputs. Returns the exit code. */
async function finish(run: BenchRun, flags: Flags, baseline: BenchRun | null, savedTo?: string): Promise<number> {
  const summary = summarize(run, analyzeRun(run));
  const drift = baseline ? compareRuns(run, baseline) : null;
  const opts = gateOptions(flags, Boolean(baseline));
  const gate: Gate | null = baseline || opts.failUnder != null ? checkGate(summary, drift, opts) : null;

  if (flags.md) await fs.writeFile(flags.md, renderMarkdown({ summary, drift, gate }), "utf8");
  // In GitHub Actions the report also goes on the run's summary page, with nothing to set up.
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) await fs.appendFile(stepSummary, `${renderMarkdown({ summary, drift, gate })}\n`, "utf8").catch(() => {});
  if (flags.out) await fs.writeFile(flags.out, JSON.stringify(run), "utf8");
  if (flags.csv) await fs.writeFile(flags.csv, renderCsv(run), "utf8");

  if (flags.json) {
    console.log(JSON.stringify({ ...summary, drift, gate, savedTo: savedTo ?? null }, null, 2));
  } else {
    console.log(renderText({ summary, drift, gate }, style(colorOn(process.stdout))));
    const files = [savedTo && `Run saved to ${savedTo}`, flags.md && `Report written to ${flags.md}`, flags.out && `Run written to ${flags.out}`, flags.csv && `Calls written to ${flags.csv}`].filter(Boolean);
    if (files.length) console.log(`\n${files.join("\n")}`);
    const next = savedTo && !run.aborted && !gate ? afterRun(run) : null;
    if (next) console.log(`\n${next}`);
  }
  return gate && !gate.passed ? 1 : 0;
}

/** Progress on stderr: one line redrawn in a terminal, a line every tenth of the run elsewhere. */
function progressReporter(total: number) {
  const tty = Boolean(process.stderr.isTTY);
  const started = Date.now();
  let failed = 0;
  let lastTenth = 0;
  return {
    sample(completed: number, ok: boolean) {
      if (!ok) failed++;
      const left = completed > 0 ? ((Date.now() - started) / completed) * (total - completed) : 0;
      const text = `${completed}/${total} calls${failed ? `, ${failed} failed` : ""}${completed < total ? `, about ${ms(left)} left` : ""}`;
      if (tty) {
        const width = 24;
        const filled = Math.round((completed / total) * width);
        process.stderr.write(`\r\x1b[2K[${"#".repeat(filled)}${".".repeat(width - filled)}] ${text}`);
      } else {
        const tenth = Math.floor((completed / total) * 10);
        if (tenth > lastTenth || completed === total) console.error(text);
        lastTenth = tenth;
      }
    },
    done() {
      if (tty) process.stderr.write("\r\x1b[2K");
    },
  };
}

/** What --dry-run prints: the run's name, its routers and how many tasks come from each set. */
function describePlan(plan: ReturnType<typeof planRun>, extra: BenchSuite[]): string {
  const sets = plan.config.suiteIds.map((id) => {
    const tasks = plan.tasks.filter((t) => t.suiteId === id);
    return [extra.find((s) => s.id === id)?.name ?? id, String(tasks.length), String(tasks.filter((t) => t.difficulty >= HARD_MIN_DIFFICULTY).length)];
  });
  return [
    plan.config.name,
    "",
    textTable(["Router", "Model"], plan.arms.map((a) => [a.label.split(" · ")[0], a.model || "its own choice"])),
    "",
    textTable(["Task set", "Tasks", "Hard"], sets, ["left", "right", "right"]),
    "",
    `Nothing was sent. Remove --dry-run to make the ${plan.totalJobs} calls.`,
  ].join("\n");
}

async function bench(flags: Flags): Promise<number> {
  gateOptions(flags, Boolean(flags.baseline)); // reject a bad check before spending anything
  const budget = number(flags, "max-spend", { min: 0 });
  let custom: BenchSuite | null = null;
  if (flags.tasks) custom = parseTasksFile(await readTasks(flags.tasks), path.basename(flags.tasks));

  const presetName = flags.preset ?? (custom ? "standard" : "quick");
  const preset = PRESETS[presetName];
  if (!preset) throw new UsageError(`Unknown preset "${presetName}". Presets: ${Object.keys(PRESETS).join(", ")}.`);
  const builtIn = flags.suites ? list(flags.suites) : custom ? [] : SUITES.filter((s) => !s.optional).map((s) => s.id);
  const maxTasks = number(flags, "max-tasks", { int: true, min: 0 }) ?? preset.maxTasksPerSuite;

  // Load the baseline before spending anything, and reuse its seed so both runs sample the same tasks.
  const baseline = flags.baseline ? await resolveRun(flags.baseline) : null;
  const seed = number(flags, "seed", { int: true }) ?? baseline?.config.seed;

  const arms = parseArms(flags);
  const config: BenchRunConfig = {
    suiteIds: [...(custom ? [custom.id] : []), ...builtIn],
    arms,
    repetitions: number(flags, "reps", { int: true, min: 1 }) ?? preset.repetitions,
    concurrency: number(flags, "concurrency", { int: true, min: 1 }) ?? 8,
    temperature: number(flags, "temperature", { min: 0 }) ?? 0,
    maxTokens: number(flags, "max-tokens", { int: true, min: 1 }) ?? 1024,
    ...(seed != null ? { seed } : {}),
    ...(maxTasks ? { maxTasksPerSuite: maxTasks } : {}),
    ...(preset.minDifficulty ? { minDifficulty: preset.minDifficulty } : {}),
    name: flags.name ?? "",
  };
  const extra = custom ? [custom] : [];
  // Resolve defaults (notably the seed) once, so the stored config reproduces the run.
  const plan = planRun(config, extra);
  if (!flags.name) {
    // "OpenRouter vs Requesty, quick", or "... on prompts.jsonl" for your own tasks.
    const names = [...new Set(plan.arms.map((a) => (a.model ? a.label : a.label.split(" · ")[0])))];
    const who = names.length <= 3 ? names.join(" vs ") : `${names.length} routers`;
    plan.config.name = custom && !builtIn.length ? `${who} on ${custom.name}` : `${who}, ${presetName}`;
  }
  const reps = plan.config.repetitions;
  console.error(
    `${plan.tasks.length} tasks × ${plan.arms.length} router${plan.arms.length === 1 ? "" : "s"}${reps > 1 ? ` × ${reps} repetitions` : ""} = ${plan.totalJobs} calls (seed ${plan.config.seed})`,
  );
  if (flags["dry-run"]) {
    console.log(describePlan(plan, extra));
    return 0;
  }

  // Stopping (Ctrl-C or --max-spend) sends nothing new and waits for the calls in flight: they are
  // already paid for, so their answers are kept and their cost is counted.
  const stop = new AbortController();
  const ctrlC = stopOnInterrupt(stop);

  const progress = progressReporter(plan.totalJobs);
  let spent = 0;
  let overBudget = false;
  const run = await runBench(
    plan.config,
    (e) => {
      if (e.type === "sample") {
        progress.sample(e.completed, e.sample.result.ok);
        // Calls already in flight still finish (and cost), so the total can end a little over.
        spent += e.sample.result.costUsd ?? 0;
        if (budget != null && spent >= budget && !overBudget && e.completed < e.totalJobs) {
          overBudget = true;
          stop.abort();
        }
      } else if (e.type === "error") console.error(`\n${e.message}`);
    },
    undefined,
    { suites: extra, stop: stop.signal },
  );
  progress.done();
  ctrlC.release();

  const saved = await saveRun(run);
  if (!saved.persisted) console.error(`The run could not be saved: ${saved.error}`);
  if (!run.samples.length) {
    console.error("No call finished, so there is nothing to report.");
    return 130;
  }
  const code = await finish(run, flags, baseline, saved.path);
  if (overBudget) {
    console.error(`\nStopped at the --max-spend limit of ${usd(budget)}: ${run.samples.length} of ${plan.totalJobs} calls finished and cost ${usd(spent)}.`);
    return 1;
  }
  return run.aborted && ctrlC.interrupted ? 130 : code;
}

async function report(flags: Flags, positionals: string[]): Promise<number> {
  const run = await resolveRun(positionals[0] ?? "latest");
  const baseline = flags.baseline ? await resolveRun(flags.baseline) : null;
  return finish(run, flags, baseline);
}

async function compare(flags: Flags, positionals: string[]): Promise<number> {
  if (positionals.length !== 2) throw new UsageError("compare needs two runs: tejrouter compare <before> <now>");
  const [before, now] = await Promise.all(positionals.map(resolveRun));
  return finish(now, flags, before);
}

async function failures(flags: Flags, positionals: string[]): Promise<number> {
  const run = await resolveRun(positionals[0] ?? "latest");
  const limit = number(flags, "limit", { int: true, min: 0 }) ?? 10;
  const all = findMisses(run);
  if (flags.json) {
    console.log(JSON.stringify(all, null, 2));
    return 0;
  }
  const st = style(colorOn(process.stdout));
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  all.forEach((arm, i) => {
    if (i) console.log("");
    console.log(st.bold(`${arm.label} got ${arm.misses.length} of ${arm.tasks} tasks wrong`));
    const shown = limit ? arm.misses.slice(0, limit) : arm.misses;
    if (!shown.length) return;
    const many = run.arms.length > 1;
    console.log(
      textTable(
        ["Task", ...(many ? ["Others right"] : []), "Model", "Why", "Reply"],
        shown.map((m) => [m.taskId, ...(many ? [`${m.othersRight} of ${m.others}`] : []), m.model ?? "", clip(m.why, 60), clip(m.reply, 60)]),
      ),
    );
    if (shown.length < arm.misses.length) console.log(st.dim(`${arm.misses.length - shown.length} more. Use --limit 0 to list every one.`));
  });
  return 0;
}

async function initFiles(): Promise<number> {
  const { written, kept } = await init();
  for (const f of written) console.log(`Wrote ${f}`);
  for (const f of kept) console.log(`Kept your ${f}`);
  console.log(
    [
      "",
      "Next:",
      `  1. Put a key for each router you use in ${ENV_FILE} (keep that file out of git).`,
      `  2. Replace the examples in ${TASKS_FILE} with your own prompts and expected answers.`,
      `  3. tejrouter bench --tasks ${TASKS_FILE}`,
      "",
      "With no keys, step 3 runs on the two offline practice routers.",
    ].join("\n"),
  );
  return 0;
}

async function routers(flags: Flags): Promise<number> {
  const statuses = providerStatuses();
  const state = (p: (typeof statuses)[number]) =>
    p.simulated ? "offline practice router" : p.configured ? `ready (${p.keySource})` : `needs ${[!p.keyHint && p.keyEnvs[0], !p.effectiveBaseUrl && p.baseUrlEnv].filter(Boolean).join(" and ")}`;
  // With --json, the only thing on stdout is the JSON.
  const say = (text: string) => void (flags.json || console.log(text));
  const ready = flags.test ? statuses.filter((p) => p.configured && !p.simulated) : [];
  say(textTable(["Id", "Router", "Status", "Default model"], statuses.map((p) => [p.id, p.name, state(p), p.defaultModel || "(set a model)"])));
  if (flags.test) say(ready.length ? "\nSending one short prompt to each router with a key:" : "\nNo router has a key to test. Add keys to .env.local.");
  const results = await Promise.all(
    ready.map(async (p) => ({
      p,
      r: await callChat({ providerId: p.id, messages: [{ role: "user", content: "Reply with the single word OK." }], maxTokens: 32, temperature: 0 }),
    })),
  );
  if (flags.json) {
    const tested = new Map(results.map(({ p, r }) => [p.id, { ok: r.ok, servedModel: r.servedModel, latencyMs: r.latencyMs, error: r.error }]));
    const row = (p: (typeof statuses)[number]) => ({ id: p.id, name: p.name, configured: p.configured, simulated: Boolean(p.simulated), defaultModel: p.defaultModel, ...(flags.test ? { test: tested.get(p.id) ?? null } : {}) });
    console.log(JSON.stringify(statuses.map(row), null, 2));
  }
  for (const { p, r } of results) {
    say(r.ok ? `  ${p.name}: ok, answered by ${r.servedModel ?? "an unnamed model"} in ${ms(r.latencyMs)}` : `  ${p.name}: failed, ${r.error}`);
  }
  return results.every((x) => x.r.ok) ? 0 : 1;
}

function suites(flags: Flags): number {
  if (flags.json) {
    const hard = (s: (typeof SUITES)[number]) => s.tasks.filter((t) => t.difficulty >= HARD_MIN_DIFFICULTY).length;
    console.log(JSON.stringify(SUITES.map((s) => ({ id: s.id, name: s.name, tasks: s.tasks.length, hard: hard(s), optional: Boolean(s.optional), description: s.description })), null, 2));
    return 0;
  }
  console.log(
    textTable(
      ["Id", "Tasks", "Hard", "", "What it tests"],
      SUITES.map((s) => [
        s.id,
        String(s.tasks.length),
        String(s.tasks.filter((t) => t.difficulty >= HARD_MIN_DIFFICULTY).length),
        s.optional ? "opt-in" : "",
        s.description.length > 90 ? `${s.description.slice(0, 89)}…` : s.description,
      ]),
      ["left", "right", "right"],
    ),
  );
  return 0;
}

async function runs(flags: Flags): Promise<number> {
  const all = await listRuns();
  if (flags.json) {
    console.log(JSON.stringify(all, null, 2));
    return 0;
  }
  if (!all.length) {
    console.log("No saved runs yet. Run `tejrouter bench` first.");
    return 0;
  }
  console.log(
    textTable(
      ["Id", "When (UTC)", "Tasks", "Routers and accuracy"],
      all.map((r) => [
        r.id,
        new Date(r.createdAt).toISOString().slice(0, 16).replace("T", " "),
        String(r.taskCount),
        r.arms.map((a) => `${getProviderSpec(a.providerId)?.name ?? a.providerId}${a.model ? ` ${a.model}` : ""} ${pct(a.accuracy, 0)}`).join(", "),
      ]),
      ["left", "left", "right"],
    ),
  );
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (e) {
    // parseArgs appends advice about positional arguments; the first sentence is the error.
    console.error(`${(e instanceof Error ? e.message : String(e)).split(". ")[0].replace(/\.$/, "")}. Run \`tejrouter --help\` for the options.`);
    return 2;
  }
  const { values: flags, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (flags.version) {
    console.log(pkg.version);
    return 0;
  }
  if (flags.help || !command || command === "help") {
    console.log(HELP);
    return 0;
  }
  loadEnv();
  try {
    switch (command) {
      case "init":
        return await initFiles();
      case "bench":
        return await bench(flags);
      case "report":
        return await report(flags, rest);
      case "compare":
        return await compare(flags, rest);
      case "failures":
        return await failures(flags, rest);
      case "learn":
        return await learn(flags, rest);
      case "route":
        return await route(flags, rest);
      case "serve":
        return await serve(flags, rest);
      case "usage":
        return await usage(flags, rest);
      case "collect":
        return await collect(flags, rest);
      case "routers":
        return await routers(flags);
      case "suites":
        return suites(flags);
      case "runs":
        return await runs(flags);
      default:
        throw new UsageError(`Unknown command "${command}". Run \`tejrouter --help\`.`);
    }
  } catch (e) {
    if ([UsageError, BenchConfigError, TasksFileError, LearnError, RoutesError].some((kind) => e instanceof kind)) {
      console.error((e as Error).message);
      return 2;
    }
    throw e;
  }
}
