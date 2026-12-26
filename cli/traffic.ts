import { existsSync } from "node:fs";
import { parseTasksFile } from "@/lib/bench/custom";
import { backoffMs, isRetryable, MAX_RETRIES, sleep } from "@/lib/bench/engine";
import { collectTasks, gradeableAnswer, settle, tellLabelsApart, toJsonl, type Answered, type CollectedTask } from "@/lib/gateway/collect";
import { readTraffic, trafficDir } from "@/lib/gateway/log";
import { summarizeUsage, type CostSum, type UsageReport } from "@/lib/gateway/usage";
import { callChat } from "@/lib/providers/client";
import { formatTarget, parseTarget, ROUTES_FILE } from "@/lib/routes";
import { ms, usd } from "@/components/report/format";
import { style, textTable, type Style } from "./render";
import { missingFor, readRoutes } from "./serve";
import { checkNewFile, colorOn, noArguments, number, stopOnInterrupt, UsageError, writeTo, type Flags } from "./shared";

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
    [u.unanswered, "no router answered"],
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
        ["Router or model", "Replies", "Failures", "Cost", "Typical time"],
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

/** The most accurate target of the benchmark the routes here came from. Only for comparison, so a broken file is no reason to stop. */
async function bestOfRoutes(): Promise<string | undefined> {
  if (!existsSync(ROUTES_FILE)) return undefined;
  try {
    return (await readRoutes(ROUTES_FILE)).learned?.best.to;
  } catch (e) {
    console.error(`No comparison with the most accurate model of your benchmark: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

export async function usage(flags: Flags, positionals: string[]): Promise<number> {
  noArguments("usage", positionals, "To look further back, use --days <n>.");
  const reference = referenceOf(flags) ?? (await bestOfRoutes());
  const { records, days } = await load(flags);
  const report = summarizeUsage(records, reference ? { reference } : {});
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(records.length ? renderUsage(report, days, style(colorOn(process.stdout)), referenceOf(flags)) : nothing(days));
  return 0;
}

interface ReferenceAnswers {
  tasks: CollectedTask[];
  /** How many of them the app got the same answer to. */
  agreed: number;
  /** Prompts that were sent and gave no answer that can be checked. */
  withoutAnswer: number;
  /** Prompts whose call failed. */
  failed: number;
  spentUsd: number;
  /** Why the rest was not sent. */
  stopped: "max-spend" | "interrupted" | null;
}

/** Ask a stronger model for the expected answers, and count how often it agrees with what the app got. */
async function answerWith(reference: string, { tasks, replies, labels }: ReturnType<typeof collectTasks>, maxSpend: number | undefined): Promise<ReferenceAnswers> {
  const { providerId, model } = parseTarget(reference);
  const benchTasks = parseTasksFile(toJsonl(tasks)).tasks;
  const out: (Answered | null)[] = tasks.map(() => null);
  let failed = 0;
  let asked = 0;
  let spentUsd = 0;
  let next = 0;
  const stop = new AbortController();
  const ctrlC = stopOnInterrupt(stop);
  const overBudget = () => maxSpend != null && spentUsd >= maxSpend;
  const worker = async () => {
    while (next < tasks.length && !overBudget() && !stop.signal.aborted) {
      const i = next++;
      const { messages } = benchTasks[i];
      const request = { providerId, ...(model ? { model } : {}), messages, temperature: 0, maxTokens: 1024 };
      let r = await callChat(request);
      asked++;
      spentUsd += r.costUsd ?? 0;
      // As the benchmark does: a rate limit or an outage of a moment should not cost a task.
      for (let tries = 1; isRetryable(r) && tries <= MAX_RETRIES && !overBudget(); tries++) {
        await sleep(backoffMs(tries, r, 1000), stop.signal);
        if (stop.signal.aborted) break;
        r = await callChat(request);
        spentUsd += r.costUsd ?? 0;
      }
      if (!r.ok) {
        failed++;
        console.error(`${reference} did not answer ${tasks[i].id}: ${r.error}`);
        continue;
      }
      const answer = r.finishReason === "length" ? null : gradeableAnswer(r.text, messages);
      if (!answer) continue;
      const { expected: _e, grader: _g, ...task } = tasks[i];
      void _e;
      void _g;
      out[i] = { task: { ...task, ...answer }, reply: r.text };
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  ctrlC.release();
  const answered = out.filter((a) => a !== null);
  const app = tasks.map((task, i) => ({ task, reply: replies[i] })).filter((_, i) => out[i]);
  // The app may have seen a label that the reference never used, and the other way round.
  tellLabelsApart([...app, ...answered], [...labels, ...answered.map(({ task: { id, category, expected } }) => ({ id, category, expected, by: reference }))]);
  const { tasks: kept, agreed } = settle(app, answered);
  const stopped = asked === tasks.length ? null : ctrlC.interrupted ? "interrupted" : "max-spend";
  return { tasks: kept, agreed, withoutAnswer: asked - failed - kept.length, failed, spentUsd, stopped };
}

/** Turn recorded traffic into a tasks file, so the next benchmark is on your own prompts. */
export async function collect(flags: Flags, positionals: string[]): Promise<number> {
  noArguments("collect", positionals, "To name the file to write, use --out <file>.");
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
  const collected = collectTasks(records, limit != null ? { limit } : {});
  const { tasks: found, skipped } = collected;
  let answers: ReferenceAnswers | null = null;
  if (found.length && reference) {
    await checkNewFile(file);
    console.error(`Asking ${reference} for the answer to ${found.length} prompt${found.length === 1 ? "" : "s"}.`);
    answers = await answerWith(reference, collected, maxSpend);
  }
  const tasks = answers?.tasks ?? found;
  // Real prompts, so only for the user's own eyes.
  if (tasks.length) await writeTo(file, toJsonl(tasks), 0o600);
  const code = answers?.stopped === "interrupted" ? 130 : tasks.length ? 0 : 1;
  const kinds = [...new Set(tasks.map((t) => t.category))];

  if (flags.json) {
    if (!records.length) console.error(nothing(days));
    const summary = {
      savedTo: tasks.length ? file : null,
      tasks: tasks.length,
      kinds: kinds.map((kind) => ({ kind, tasks: tasks.filter((t) => t.category === kind).length })),
      skipped,
      reference: answers && { target: reference, agreed: answers.agreed, withoutAnswer: answers.withoutAnswer, failed: answers.failed, spentUsd: answers.spentUsd, stopped: answers.stopped },
    };
    console.log(JSON.stringify(summary, null, 2));
    return code;
  }
  if (!records.length) {
    console.log(nothing(days));
    return code;
  }
  const lines: string[] = [];
  if (answers) {
    if (tasks.length) lines.push(`${reference} gave the same answer your app got on ${answers.agreed} of ${tasks.length} (cost ${usd(answers.spentUsd)}).`);
    if (answers.failed) lines.push(`${answers.failed} left out: the call to ${reference} failed.`);
    if (answers.withoutAnswer) lines.push(`${answers.withoutAnswer} left out: ${reference} gave no answer that can be checked.`);
    if (answers.stopped === "max-spend") lines.push(`Stopped at the --max-spend limit of ${usd(maxSpend)}.`);
    if (answers.stopped === "interrupted") lines.push(`Stopped by Ctrl-C after ${tasks.length + answers.withoutAnswer + answers.failed} of ${found.length} prompts.`);
  }
  if (skipped.length) lines.push("Left out:", ...skipped.map((s) => `  ${s.count}  ${s.reason}`));
  if (!tasks.length) {
    console.log(["No request can be turned into a task.", ...lines].join("\n"));
    return code;
  }
  console.log(
    [
      `Wrote ${tasks.length} task${tasks.length === 1 ? "" : "s"} to ${file} (${kinds.join(", ")}).`,
      ...lines,
      "",
      reference
        ? `The expected answers are what ${reference} replied. Read them before you trust a score based on them.`
        : "The expected answers are what your app was sent, right or wrong, which favours the model that sent them. Correct them, or let a stronger model answer with --reference openrouter=<model>.",
      `The file holds real prompts, so keep it out of git if they are private. Next: tejrouter bench --tasks ${file}`,
    ].join("\n"),
  );
  return code;
}
