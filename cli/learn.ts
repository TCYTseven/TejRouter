import { existsSync, promises as fs, statSync } from "node:fs";
import { CUSTOM_SUITE_ID, parseTasksFile } from "@/lib/bench/custom";
import type { BenchRun } from "@/lib/bench/types";
import { learnRoutes, promptText, ROUTES_FILE, type LearnReport, type Prefer, type RoutesFile } from "@/lib/routes";
import { ms, pct, usd } from "@/components/report/format";
import { style, textTable, type Style } from "./render";
import { colorOn, points, readTasks, resolveRun, UsageError, writeTo, type Flags } from "./shared";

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
  const out = [st.bold(r.runName), st.dim(`${r.tasks} tasks, ${r.singles.length} routers or models`), "", st.bold(r.verdict[0]), ...r.verdict.slice(1)];
  if (r.strategy === "by-kind") out.push("", kindsTable(r));
  if (r.notes.length) out.push("", st.bold("Notes"), ...r.notes.map((n) => `- ${n}`));
  return out.join("\n");
}

/**
 * Write the routes without losing changes made by hand: a file `learn` did not write stays as it is, and one it
 * did is copied to .bak when the routes in it are different, or to .bak.2 and so on when that name is taken.
 */
async function save(file: string, routes: RoutesFile): Promise<{ replaced: boolean; backup: string | null }> {
  let old = "";
  // --out can also name a pipe, which holds no routes to lose.
  if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
    old = await fs.readFile(file, "utf8").catch((e: Error) => {
      throw new UsageError(`Could not read ${file}, which these routes would replace: ${e.message}`);
    });
  }
  let backup: string | null = null;
  if (old.trim()) {
    const there = parsed(old);
    if (there === undefined) throw new UsageError(`${file} is not valid JSON, so it was left as it is. Fix it, or name another file with --out.`);
    if (!there?.learned) {
      throw new UsageError(
        `${file} was not written by \`tejrouter learn\` (it has no "learned" part), so it was left as it is. Name another file with --out, such as --out tejrouter.routes.learned.json, or move this one away first.`,
      );
    }
    const content = (r: Partial<RoutesFile>) => JSON.stringify({ ...r, createdAt: "" });
    if (content(there) !== content(routes)) {
      backup = `${file}.bak`;
      for (let n = 2; existsSync(backup); n++) backup = `${file}.bak.${n}`;
      await writeTo(backup, old);
    }
  }
  await writeTo(file, `${JSON.stringify(routes, null, 2)}\n`);
  return { replaced: Boolean(old.trim()), backup };
}

/** Undefined when it is not JSON. */
function parsed(text: string): Partial<RoutesFile> | null | undefined {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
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
  const { replaced, backup } = await save(file, routes);
  if (flags.json) {
    if (backup) console.error(`The routes that were in ${file} are now in ${backup}.`);
    console.log(JSON.stringify({ ...report, savedTo: file }, null, 2));
    return 0;
  }
  console.log(render(report, style(colorOn(process.stdout))));
  console.log(
    [
      "",
      `Routes ${replaced ? "replaced in" : "written to"} ${file}. ${backup ? `The ones that were there are now in ${backup}.` : "They are plain JSON: change any of them by hand."}`,
      `Next: tejrouter serve${file === ROUTES_FILE ? "" : ` --routes ${file}`}`,
    ].join("\n"),
  );
  return 0;
}
