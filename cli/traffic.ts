import { existsSync, promises as fs } from "node:fs";
import { parseTasksFile } from "@/lib/bench/custom";
import { grade } from "@/lib/bench/graders";
import { collectTasks, gradeableAnswer, toJsonl, type CollectedTask } from "@/lib/gateway/collect";
import { readTraffic, trafficDir } from "@/lib/gateway/log";
import { summarizeUsage, type CostSum, type UsageReport } from "@/lib/gateway/usage";
import { callChat } from "@/lib/providers/client";
import { formatTarget, parseTarget, ROUTES_FILE } from "@/lib/routes";
import { ms, usd } from "@/components/report/format";
import { style, textTable, type Style } from "./render";
import { missingFor, readRoutes } from "./serve";
import { colorOn, number, UsageError, type Flags } from "./shared";

/** What to do with the traffic `tejrouter serve` logged: see what it cost, and turn it into a benchmark. */

const DEFAULT_DAYS = 30;
const COLLECTED_FILE = "traffic.jsonl";
const DAY_MS = 86_400_000;

async function load(flags: Flags) {
  const days = number(flags, "days", { min: 0 }) ?? DEFAULT_DAYS;
  const { records, skipped } = await readTraffic({ since: Date.now() - days * DAY_MS });
  if (skipped) console.error(`${skipped} line${skipped === 1 ? "" : "s"} of the log could not be read and ${skipped === 1 ? "is" : "are"} left out.`);
  return { records, days };
}

const nothing = (days: number) => `No requests in the last ${days} day${days === 1 ? "" : "s"} in ${trafficDir()}. Start \`tejrouter serve\` and point an app at it.`;
const requests = (n: number) => `${n.toLocaleString("en-US")} request${n === 1 ? "" : "s"}`;

/** "$0.41", with what is missing from it said next to it. */
function spent(c: CostSum): string {
  if (c.knownUsd == null) return "cost unknown";
  return `${usd(c.knownUsd)}${c.unknownRequests ? ` and ${requests(c.unknownRequests)} of unknown cost` : ""}`;
}

function renderUsage(u: UsageReport, days: number, st: Style, asked?: string): string {
  const cost = (c: CostSum) => (c.knownUsd == null ? "unknown" : `${usd(c.knownUsd)}${c.unknownRequests ? "+" : ""}`);
  const out = [
    st.bold(`${requests(u.requests)} in the last ${days} day${days === 1 ? "" : "s"}: ${spent(u.cost)}`),
    `${u.answered.toLocaleString("en-US")} answered${u.medianLatencyMs == null ? "" : `, typically in ${ms(u.medianLatencyMs)}`}.`,
  ];
  if (u.rescued) out.push(`${requests(u.rescued)} got an answer from a fallback after the first choice failed.`);
  const lost = [
    [u.unanswered, "no target answered"],
    [u.brokenOff, "the reply broke off"],
    [u.rejected, "the request was refused"],
    [u.cancelled, "the caller hung up"],
  ] as const;
  const missed = lost.filter(([n]) => n > 0).map(([n, why]) => `${why} (${n.toLocaleString("en-US")})`);
  if (missed.length) out.push(`Without a full answer: ${missed.join(", ")}.`);
  if (u.byKind.length) {
    out.push("", textTable(["Kind of task", "Requests", "Cost", "Typical time"], u.byKind.map((k) => [k.kind ?? "anything else", k.requests.toLocaleString("en-US"), cost(k.cost), ms(k.medianLatencyMs)]), ["left", "right", "right", "right"]));
  }
  if (u.byTarget.length) {
    out.push(
      "",
      textTable(
        ["Target", "Replies", "Failures", "Cost", "Typical time"],
        u.byTarget.map((t) => [t.target, t.requests.toLocaleString("en-US"), t.failures.toLocaleString("en-US"), cost(t.cost), ms(t.medianLatencyMs)]),
        ["left", "right", "right", "right", "right"],
      ),
    );
  }
  const notes: string[] = [];
  if (u.cost.estimatedRequests) notes.push(`${usd(u.cost.listPriceEstimateUsd)} of the total is an estimate from list prices, for ${requests(u.cost.estimatedRequests)} whose router reported no cost.`);
  if (u.cost.unknownRequests) notes.push(`A + means the real total is higher: some requests have no known cost.`);
  const r = u.reference;
  if (r && r.listPriceEstimateUsd != null && r.served.knownUsd != null) {
    notes.push(
      `The same tokens at the list price of ${r.model} would have cost about ${usd(r.listPriceEstimateUsd)}, against ${usd(r.served.knownUsd)} (${requests(r.requests)} compared). A different model writes replies of a different length, so take it as a rough guide.`,
    );
  } else if (asked) {
    notes.push(r ? "No request has both token counts and a known cost, so there is nothing to compare." : `The list price of ${asked} is not known, so there is nothing to compare with.`);
  }
  if (notes.length) out.push("", st.bold("Notes"), ...notes.map((n) => `- ${n}`));
  return out.join("\n");
}

/** A target from --reference, checked before anything is read or sent. */
function referenceOf(flags: Flags): string | undefined {
  return flags.reference === undefined ? undefined : formatTarget(parseTarget(flags.reference));
}

export async function usage(flags: Flags): Promise<number> {
  // Without --reference, compare with the most accurate target of the benchmark the routes came from.
  const reference = referenceOf(flags) ?? (existsSync(ROUTES_FILE) ? (await readRoutes(ROUTES_FILE)).learned?.best.to : undefined);
  const { records, days } = await load(flags);
  const report = summarizeUsage(records, reference ? { reference } : {});
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(records.length ? renderUsage(report, days, style(colorOn(process.stdout)), referenceOf(flags)) : nothing(days));
  return 0;
}

/** Ask a stronger model for the expected answers, and count how often it agrees with what the app got. */
async function answerWith(reference: string, tasks: CollectedTask[], maxSpend: number | undefined): Promise<{ tasks: CollectedTask[]; agreed: number; dropped: number; spentUsd: number; stopped: boolean }> {
  const { providerId, model } = parseTarget(reference);
  const benchTasks = parseTasksFile(toJsonl(tasks)).tasks;
  const out: (CollectedTask | null)[] = tasks.map(() => null);
  let agreed = 0;
  let asked = 0;
  let spentUsd = 0;
  let next = 0;
  const stopped = () => maxSpend != null && spentUsd >= maxSpend;
  const worker = async () => {
    while (next < tasks.length && !stopped()) {
      const i = next++;
      const { messages } = benchTasks[i];
      const r = await callChat({ providerId, ...(model ? { model } : {}), messages, temperature: 0, maxTokens: 1024 });
      asked++;
      spentUsd += r.costUsd ?? 0;
      if (!r.ok) {
        console.error(`${reference} did not answer ${tasks[i].id}: ${r.error}`);
        continue;
      }
      const answer = r.finishReason === "length" ? null : gradeableAnswer(r.text, messages);
      if (!answer) continue;
      if ((await grade(benchTasks[i], r.text)).correct) agreed++;
      const { expected: _e, grader: _g, ...task } = tasks[i];
      void _e;
      void _g;
      out[i] = { ...task, ...answer };
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  const kept = out.filter((t): t is CollectedTask => t !== null);
  return { tasks: kept, agreed, dropped: asked - kept.length, spentUsd, stopped: stopped() && asked < tasks.length };
}

/** Turn recorded traffic into a tasks file, so the next benchmark is on your own prompts. */
export async function collect(flags: Flags): Promise<number> {
  const file = flags.out ?? COLLECTED_FILE;
  if (existsSync(file)) throw new UsageError(`${file} already exists, and you may have corrected answers in it. Pick another name with --out.`);
  const limit = number(flags, "limit", { int: true, min: 1 });
  const maxSpend = number(flags, "max-spend", { min: 0 });
  const reference = referenceOf(flags);
  if (reference) {
    const problem = missingFor(reference);
    if (problem) throw new UsageError(`${reference} ${problem}.`);
  }
  const { records, days } = await load(flags);
  if (!records.length) {
    console.log(nothing(days));
    return 1;
  }
  const found = collectTasks(records, limit != null ? { limit } : {});
  let { tasks } = found;
  const lines: string[] = [];
  if (tasks.length && reference) {
    console.error(`Asking ${reference} for the answer to ${tasks.length} prompt${tasks.length === 1 ? "" : "s"}.`);
    const r = await answerWith(reference, tasks, maxSpend);
    tasks = r.tasks;
    if (tasks.length) lines.push(`${reference} gave the same answer your app got on ${r.agreed} of ${tasks.length} (cost ${usd(r.spentUsd)}).`);
    if (r.dropped) lines.push(`${r.dropped} left out: ${reference} gave no answer that can be checked.`);
    if (r.stopped) lines.push(`Stopped at the --max-spend limit of ${usd(maxSpend)}.`);
  }
  const skipped = found.skipped.filter((s) => s.count > 0).map((s) => `  ${s.count}  ${s.reason}`);
  if (!tasks.length) {
    console.log(["No request can be turned into a task.", ...lines, ...(skipped.length ? ["Left out:", ...skipped] : [])].join("\n"));
    return 1;
  }
  await fs.writeFile(file, toJsonl(tasks), { encoding: "utf8", mode: 0o600 });
  const kinds = [...new Set(tasks.map((t) => t.category))];
  console.log(
    [
      `Wrote ${tasks.length} task${tasks.length === 1 ? "" : "s"} to ${file} (${kinds.join(", ")}).`,
      ...lines,
      ...(skipped.length ? ["Left out:", ...skipped] : []),
      "",
      reference
        ? `The expected answers are what ${reference} replied. Read them before you trust a score based on them.`
        : "The expected answers are what your app was sent, right or wrong, which favours the model that sent them. Correct them, or let a stronger model answer with --reference openrouter=<model>.",
      `The file holds real prompts, so keep it out of git if they are private. Next: tejrouter bench --tasks ${file}`,
    ].join("\n"),
  );
  return 0;
}
