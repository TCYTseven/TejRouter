import { existsSync, promises as fs } from "node:fs";
import { CUSTOM_SUITE_ID, parseTasksFile } from "@/lib/bench/custom";
import type { BenchRun } from "@/lib/bench/types";
import { learnRoutes, promptText, ROUTES_FILE, type LearnReport, type Prefer } from "@/lib/routes";
import { ms, pct, usd } from "@/components/report/format";
import { style, textTable, type Style } from "./render";
import { colorOn, points, readTasks, resolveRun, UsageError, type Flags } from "./shared";

const PREFER: Prefer[] = ["cost", "speed", "accuracy"];

/** The prompts behind a run on your own tasks, for runs saved before prompts were kept with them. */
async function promptsOf(file: string, run: BenchRun): Promise<Map<string, string>> {
  const suite = parseTasksFile(await readTasks(file), file);
  const texts = new Map(suite.tasks.map((t) => [t.id, promptText(t.messages)]));
  const own = run.tasks.filter((t) => t.suiteId === CUSTOM_SUITE_ID);
  const absent = own.filter((t) => !t.prompt && !texts.has(t.id));
  if (absent.length) throw new UsageError(`${file} is not the file this run used: it has no task "${absent[0].id.split("/").slice(1).join("/")}".`);
  return texts;
}

/** Where each kind goes, what that target got there, and what the most accurate one got. */
function kindsTable(r: LearnReport): string {
  const speed = r.prefer === "speed";
  const price = (e: { costUsd: number | null; latencyMs: number | null }) => (speed ? ms(e.latencyMs) : usd(e.costUsd));
  return textTable(
    ["Kind of task", "Tasks", "Send to", "Right", speed ? "Typical time" : "Cost per answer", "Most accurate"],
    r.kinds.map((k) => [
      k.routed ? k.kind : `${k.kind} (default)`,
      String(k.tasks),
      k.to,
      pct(k.evidence.accuracy, 0),
      price(k.evidence),
      k.best.to === k.to ? "the same" : `${k.best.to}, ${pct(k.best.accuracy, 0)} at ${price(k.best)}`,
    ]),
    ["left", "right", "left", "right", "right"],
  );
}

function render(r: LearnReport, st: Style): string {
  const out = [st.bold(r.runName), st.dim(`${r.tasks} tasks, ${r.singles.length} targets`), "", st.bold(r.verdict[0]), ...r.verdict.slice(1)];
  if (r.strategy === "by-kind") out.push("", kindsTable(r));
  if (r.notes.length) out.push("", st.bold("Notes"), ...r.notes.map((n) => `- ${n}`));
  return out.join("\n");
}

/** Turn a run into a routes file for `tejrouter serve`. */
export async function learn(flags: Flags, positionals: string[]): Promise<number> {
  if (flags.prefer !== undefined && !PREFER.includes(flags.prefer as Prefer)) throw new UsageError(`--prefer must be cost, speed or accuracy, got "${flags.prefer}".`);
  const maxLoss = points(flags, "max-loss");
  const run = await resolveRun(positionals[0] ?? "latest");
  const { routes, report } = learnRoutes(run, {
    ...(flags.tasks ? { texts: await promptsOf(flags.tasks, run) } : {}),
    ...(flags.prefer ? { prefer: flags.prefer as Prefer } : {}),
    ...(maxLoss != null ? { maxLoss } : {}),
  });
  const file = flags.out ?? ROUTES_FILE;
  const replaced = existsSync(file);
  await fs.writeFile(file, `${JSON.stringify(routes, null, 2)}\n`, "utf8");
  if (flags.json) {
    console.log(JSON.stringify({ ...report, savedTo: file }, null, 2));
    return 0;
  }
  console.log(render(report, style(colorOn(process.stdout))));
  console.log(
    [
      "",
      `Routes ${replaced ? "replaced in" : "written to"} ${file}. They are plain JSON: change any of them by hand.`,
      `Next: tejrouter serve${file === ROUTES_FILE ? "" : ` --routes ${file}`}`,
    ].join("\n"),
  );
  return 0;
}
