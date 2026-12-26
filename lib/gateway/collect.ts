import { parseTasksFile } from "@/lib/bench/custom";
import { containsPhrase, countWords, extractAnswerBlock, extractAnswerLine, gradeWith, normalizeText } from "@/lib/bench/grade-core";
import type { BenchTask, GraderSpec } from "@/lib/bench/types";
import { DENSE } from "@/lib/routes/text";
import { hashString } from "@/lib/stats/rng";
import type { ChatMessage } from "@/lib/types";
import type { TrafficRecord } from "./types";

/**
 * Turns recorded traffic into a tasks file (lib/bench/custom.ts), so the benchmark can run on
 * your own prompts. The expected answer is what a router replied, so a task is only as right as
 * that reply, and only replies another router could be expected to match are used: a JSON object,
 * a number, or a few words. Anything longer would need a judge. Every answer is graded against
 * the reply it came from before it is kept.
 */

/** An expected answer, with a grader when the one parseTasksFile would pick does not fit. Spread it into a task. */
export interface GradeableAnswer {
  expected: unknown;
  grader?: "contains" | GraderSpec;
}

export interface CollectedTask extends GradeableAnswer {
  /** Made from the messages alone, so the same prompt has the same id in every file. */
  id: string;
  category: string;
  /** `system` and `prompt`, or `messages` when there is more than one system and one user message. */
  system?: string;
  prompt?: string;
  messages?: ChatMessage[];
}

const WHY = {
  failed: "the request failed or was cancelled",
  notRecorded: "the messages were not recorded (that takes serve --record, and messages that are all text)",
  noReply: "the reply was cut short, or held more than text",
  notChat: "the conversation does not end with a message from the user",
  repeat: "the same prompt again, a newer reply was used",
  empty: "the reply is empty",
  cutOff: "the reply looks cut off, or is JSON that does not parse",
  refusal: "the router declined to answer",
  chat: "the reply is a greeting or a question back",
  json: "the JSON reply has no short field to compare",
  fields: "the prompt does not name the fields of the JSON reply, so another router would pick its own",
  long: "the reply is too long to check without a judge",
  sentence: "the reply is a sentence, which another router would word differently",
  formatted: "the reply is code or formatted text",
  madeUp: "the prompt asks for something made up, such as a title",
  unclear: "the reply has no single answer the graders can find",
} as const;

// ---------------------------------------------------------------------------
// Replies to answers
// ---------------------------------------------------------------------------

const MAX_ANSWER_WORDS = 8;
const MAX_ANSWER_CHARS = 120;
/** Words allowed before a bold answer or after a yes or no, and around a JSON object. */
const MAX_WORDS_AROUND = 25;
const MAX_LINE_CHARS = 400;
const MAX_REPLY_CHARS = 50_000;

const straight = (s: string) => s.replace(/’/g, "'");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The task as the benchmark will see it. */
const taskOf = (answer: GradeableAnswer): BenchTask => parseTasksFile(JSON.stringify({ prompt: "?", ...answer })).tasks[0];

/**
 * True when the grader accepts the reply the answer came from, and gives an empty one nothing. Only the
 * fields of a JSON answer count one by one, so there "{}" may be partly right: a null matches a missing field.
 */
function gradesRight(answer: GradeableAnswer, reply: string): boolean {
  const task = taskOf(answer);
  const on = (text: string) => gradeWith(task, text, () => ({ passed: 0, total: 1, failures: [] }));
  const nothing = (text: string) => (isObject(answer.expected) ? !on(text).correct : on(text).score === 0);
  return on(reply).correct && nothing("") && nothing("{}");
}

/** Accepts replies that hold `text` and none of `others`. */
const onlyPhrase = (text: string, others: string[]): GraderSpec => ({ kind: "contains", all: [text], none: others, strict: true });

/** Words in a text. Scripts written without spaces count one per character. */
const wordsIn = (s: string) => countWords(s.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu, " $& "));

/** Lowercase verbs and pronouns, or a sentence opening: "Rome is", "It depends", but not "IT support" or "Life Is Beautiful". */
const CLAUSE = new RegExp(
  [
    String.raw`(?:^|\s)(?:is|are|was|were|has|have|had|does|did|it|you|we|they)(?=[\s,.;:!]|$)`,
    String.raw`^(?:I|It|You|We|They|There|Here|This|That|Please)\s`,
    String.raw`n't\b|\w'(?:re|m|ve|ll)\b|\b(?:[Ii]t|[Tt]hat|[Tt]here|[Hh]ere|[Ww]hat|[Hh]e|[Ss]he|[Ll]et)'s\b`,
  ].join("|"),
);

/** `ended`: the text had a final stop, now removed. */
function isSentence(text: string, ended: boolean): boolean {
  const words = wordsIn(text);
  return (ended && words >= 4) || (words >= 2 && CLAUSE.test(straight(text)));
}

const isShort = (s: string) => s.length <= MAX_ANSWER_CHARS && !/[\r\n]/.test(s) && wordsIn(s) <= MAX_ANSWER_WORDS;

/** Fields that hold prose, and a model's own certainty: no two routers write the same. */
const FREE_TEXT_FIELD = /(?:reason(?:ing)?|rationale|explanation|justification|summary|description|comment|note|thought|analysis)s?$/i;
const CERTAINTY_FIELD = /confidence|probability|certainty|likelihood/i;

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * The part of a JSON reply the json grader can fairly compare: numbers, booleans, nulls and
 * short text in fields that pass `named`, also inside nested objects. Lists are left out
 * because they must match whole.
 */
function comparableFields(o: Record<string, unknown>, named: (key: string) => boolean, depth = 0): Record<string, unknown> {
  const kept = Object.entries(o).flatMap(([key, v]): [string, unknown][] => {
    if (!named(key)) return [];
    if (isObject(v)) {
      const inner = depth < 8 ? comparableFields(v, named, depth + 1) : {};
      return hasValue(inner) ? [[key, inner]] : [];
    }
    if (v === null || typeof v === "boolean") return [[key, v]];
    if (typeof v === "number") return Number.isFinite(v) && !CERTAINTY_FIELD.test(key) && !(/score/i.test(key) && !Number.isInteger(v)) ? [[key, v]] : [];
    if (typeof v !== "string" || FREE_TEXT_FIELD.test(key)) return [];
    // An empty field and a null both say "not there", and null also matches an empty string.
    if (!v.trim()) return [[key, null]];
    return isShort(v) && !isSentence(v.trim().replace(/[.!]$/, ""), /[.!]\s*$/.test(v)) ? [[key, v]] : [];
  });
  // fromEntries, unlike assignment, keeps a field named "__proto__".
  return Object.fromEntries(kept);
}

const hasValue = (v: unknown): boolean => (isObject(v) ? Object.values(v).some(hasValue) : v !== null);

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** The JSON object or list a reply consists of, allowing one code fence and a little prose around it. */
function jsonIn(reply: string): object | undefined {
  const container = (v: unknown) => (v !== null && typeof v === "object" ? v : undefined);
  const whole = container(parseJson(reply));
  if (whole) return whole;
  const fences = [...reply.matchAll(/```[\w-]*([\s\S]*?)```/g)];
  if (fences.length > 1) return undefined;
  const body = fences.length ? fences[0][1] : reply;
  const list = /^\s*\[/.test(body);
  const start = body.indexOf(list ? "[" : "{");
  const end = body.lastIndexOf(list ? "]" : "}") + 1;
  if (start < 0 || /\[\s*$/.test(body.slice(0, start))) return undefined;
  const around = body.slice(0, start) + body.slice(end) + (fences.length ? reply.replace(fences[0][0], " ") : "");
  if (wordsIn(around) > MAX_WORDS_AROUND) return undefined;
  return container(parseJson(body.slice(start, end)));
}

const DECLINED = /^(?:(?:i'm|i am|we're) (?:sorry|unable|not able)|sorry\b|i (?:can't|cannot|can not|won't)|unable to|as an ai\b)/i;
const SMALL_TALK = /^(?:hi|hello|hey|sure|thanks|thank you|you're welcome|got it)(?: there)?$/i;

const NUMBER = /^([-−–+]?)\s?[$€£¥₹]?\s?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)\s?%?$/;

function numberAnswer(s: string): GradeableAnswer | null {
  const m = NUMBER.exec(s);
  if (!m) return null;
  const digits = m[2].replace(/,/g, "");
  // "02139" and a 20 digit account number are names, not amounts.
  if (/^0\d/.test(digits) || digits.replace(".", "").length > 15) return null;
  const value = (/[-−–]/.test(m[1]) ? -1 : 1) * Number(digits);
  // The numeric grader allows a millionth, or a billionth of the size: too loose for a phone number or a tiny rate.
  const size = Math.abs(value);
  const strict = size >= 1e8 || (size > 0 && size < 1e-3);
  return { expected: value, ...(strict ? { grader: { kind: "numeric" as const, tolerance: 0, relative: true } } : {}) };
}

/** Text that must appear in a reply. The grader is named when parseTasksFile would read the text as a number. */
function textAnswer(expected: string): GradeableAnswer {
  return taskOf({ expected }).grader.kind === "contains" ? { expected } : { expected, grader: "contains" };
}

/** Take off list and heading marks, wrapping quotes and markdown, emoji at either end and the final stop. */
function tidy(line: string): { text: string; ended: boolean } {
  let text = line.trim().replace(/^(?:[-*•>]|#{1,6})\s+/, "");
  let ended = false;
  for (let before = ""; before !== text; ) {
    before = text;
    text = text
      .replace(/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0F|\u200D|\s)+|(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0F|\u200D|\s)+$/gu, "")
      .replace(/^(\*\*|\*|`|"|'|\$\$|\$)(.+)\1$/, (all, mark: string, inner: string) => (inner.includes(mark) ? all : inner))
      .replace(/^[“«‘]([^“”«»]+)[”»’]$/, "$1")
      .replace(/^\\boxed\{([^{}]*)\}$/, "$1");
    if (/[.!。！;]$/.test(text)) {
      ended = true;
      text = text.replace(/[.!。！;]+$/, "");
    }
  }
  return { text, ended };
}

/** The answer in a single line, or why there is none. */
function answerInLine(line: string): GradeableAnswer | string {
  if (line.length > MAX_LINE_CHARS) return WHY.long;
  if (/(?:\.{3}|…|[,:(=–—])$/.test(line)) return WHY.cutOff;
  const { text, ended } = tidy(
    line
      .replace(/^(?:the\s+)?(?:(?:final|correct)\s+)?answer\s+is:?\s+/i, "")
      .replace(/^[a-z]\s*=\s*/i, "")
      // "**Sentiment:** Positive", "Total: $45.20". One label only: two make a list of fields.
      .replace(/^(?!(?:yes|no)\b)(\*\*)?\p{L}[\p{L} ]{0,30}(?:\1:|:\1)\s+(?!.*:\s)/iu, ""),
  );
  if (/[?？]$/.test(text) || SMALL_TALK.test(straight(text))) return WHY.chat;
  const number = numberAnswer(text);
  if (number) return number;
  // The letter of a multiple choice option, alone or before the option's text.
  const letter = /^\(?([A-H])(?:\)(?!.*[A-H]\))(?:\s|$)|$)/.exec(text);
  if (letter) return { expected: letter[1], grader: { kind: "choice", choices: [..."ABCDEFGH"] } };

  const words = wordsIn(text);
  if (!words) return WHY.unclear;
  const yesNo = /^(yes|no)(?:$|[,;:!–—]|\.(?!\s*\d)|\s[–—-])/i.exec(text);
  if (yesNo && words <= MAX_WORDS_AROUND && !/\b(?:I|you|your|we)\b/i.test(text)) {
    return /yes/i.test(yesNo[1]) ? { expected: "Yes" } : { expected: "No", grader: onlyPhrase("No", ["Yes"]) };
  }
  // "The capital of France is **Paris**." A single marked span at the end is the answer.
  const span = /^[^*`]+(?:\*\*([^*`]+)\*\*|`([^*`]+)`)$/.exec(text);
  if (span && words <= MAX_WORDS_AROUND) return answerInLine(span[1] ?? span[2]);
  if (!isShort(text)) return WHY.long;
  if (isSentence(text, ended)) return WHY.sentence;
  if (/\*\*|[`{}\\|]|^\[|\]\(|\[\d+\]/.test(text)) return WHY.formatted;
  return textAnswer(text);
}

/** The answer a reply gives, or why it cannot be used as one. */
function readReply(full: string, chat?: ChatMessage[]): GradeableAnswer | string {
  // Some routers put a reasoning model's thinking in the reply.
  const reply = full.trim().replace(/^<think>[\s\S]*?<\/think>\s*/, "");
  if (!reply) return WHY.empty;
  if (reply.length > MAX_REPLY_CHARS) return WHY.long;

  const json = jsonIn(reply);
  if (json) {
    if (!isObject(json) || !hasValue(comparableFields(json, () => true))) return WHY.json;
    // The fields may have come from a schema sent next to the messages, which a tasks file cannot hold.
    const said = chat && squash(chat.map((m) => m.content).join("\n"));
    const expected = comparableFields(json, (key) => said === undefined || said.includes(squash(key)));
    return hasValue(expected) ? { expected } : WHY.fields;
  }
  if ((reply.match(/```/g)?.length ?? 0) % 2 || /^(?:\{|<think>)/.test(reply)) return WHY.cutOff;
  if (DECLINED.test(straight(reply))) return WHY.refusal;

  // "Answer: 42", also after the working: the line the graders look at first.
  const marked = extractAnswerLine(reply);
  if (marked) {
    // One marker, and one line after it: more lines are part of the answer unless a blank line comes first.
    const block = extractAnswerBlock(reply)!;
    if (!block.startsWith(marked) || !/^[ \t]*(?:\r?\n[ \t]*\r?\n|$)/.test(block.slice(marked.length))) return WHY.unclear;
    // extractAnswerLine takes the opening half of "Answer: **42**" off.
    return answerInLine(marked.replace(/^([^*]+)\*\*(\.?)$/, "$1$2"));
  }
  const inner = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(reply)?.[1].trim() ?? reply;
  if (/[\r\n]/.test(inner)) return inner === reply ? WHY.long : WHY.formatted;
  return answerInLine(inner);
}

const ASKS_TO_INVENT =
  /\b(?:write|generate|create|provide|suggest|propose|draft|invent|brainstorm|think of|come up with)\b[^.?!\n]{0,60}\b(?:titles?|headlines?|slogans?|taglines?|captions?|subject lines?|(?<!\bthe )names?)\b/i;

/**
 * Asks for a short text to be made up, as chat apps do to title a conversation. The reply is
 * easy to compare, but no other router would write the same one. Instructions sit at either
 * end of a long message, so what is between them is not searched.
 */
const asksToInvent = (chat: ChatMessage[]) =>
  chat.some((m, i) => (m.role === "system" || i === chat.length - 1) && [m.content.slice(0, 300), m.content.slice(-300)].some((s) => ASKS_TO_INVENT.test(s)));

function answerOrReason(reply: string, chat?: ChatMessage[]): GradeableAnswer | string {
  const answer = readReply(reply, chat);
  if (typeof answer === "string") return answer;
  if (chat && typeof answer.expected === "string" && asksToInvent(chat)) return WHY.madeUp;
  return gradesRight(answer, reply) ? answer : WHY.unclear;
}

/**
 * The expected answer to take from a reply, or null when it cannot be checked without a judge.
 * The benchmark's graders accept the reply itself for whatever this returns. Pass the messages
 * it replies to where they are known: some replies only make a fair test with certain prompts.
 */
export function gradeableAnswer(reply: string, chat?: ChatMessage[]): GradeableAnswer | null {
  const answer = answerOrReason(reply, chat);
  return typeof answer === "string" ? null : answer;
}

// ---------------------------------------------------------------------------
// Records to tasks
// ---------------------------------------------------------------------------

/** Whether a tasks file can ask this conversation again. */
function canAskAgain(chat: ChatMessage[]): boolean {
  const last = chat[chat.length - 1];
  return chat.every((m) => ["system", "user", "assistant"].includes(m?.role) && typeof m.content === "string") && last?.role === "user" && !!last.content.trim();
}

function promptFields(messages: ChatMessage[]): Pick<CollectedTask, "system" | "prompt" | "messages"> {
  const [first, second] = messages;
  if (messages.length === 1) return { prompt: first.content };
  if (messages.length === 2 && first.role === "system" && first.content.trim()) return { system: first.content, prompt: second.content };
  return { messages };
}

/** A task and the reply its answer was taken from. */
export interface Answered {
  task: CollectedTask;
  reply: string;
}

/** What one prompt was answered with, and by which model. */
export type Label = Pick<CollectedTask, "id" | "category" | "expected"> & { by: string };

const NEGATED = /^(?:not|non|no|nicht|keine?|nao|не)[\s_-]+(.+)$|^不(.+)$/;

/** A text that a model answers this many prompts of one kind with is a label rather than a name or a fact. */
const LABEL_PROMPTS = 3;

// Around the answers a prompt lists, in the form of normalizeText. \b only knows the letters a to z.
const word = (words: string) => String.raw`(?<![\p{L}\p{N}])(?:${words})(?![\p{L}\p{N}])`;
const AND_OR = String.raw`${word("or|and|vs|to|oder|und|bis|o|ou|u|y|e|et|или|и")}|或|和|还是|還是|、`;
const EDGE = String.raw`[,.;:/|="'\x60*()\[\]{}<>?!\n，。；：？！「」“”（）]|\s[-–—]|${AND_OR}`;
const BEFORE = String.raw`(?:^|\n)\s*[-•\d.)]*|${EDGE}|${word("use|say|answer|reply|with|either|mit")}`;
const AFTER = String.raw`$|${EDGE}|\d+[.)]|${word("if|for|when|means|priority|severity|risk|level")}|から`;

const partsOf = (label: string) => label.split(/[\s_-]+/);
const labelPattern = (label: string) =>
  partsOf(label)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
    .join(String.raw`[\s_\-]+`);

/** Whether a prompt lists `label` as one of the answers to give: "high or very high", but not "a very high wall". */
const offers = (prompt: string, label: string) =>
  // Most prompts do not have the label at all, and the pattern takes far longer to build than to look for its parts.
  partsOf(label).every((w) => prompt.includes(w)) && new RegExp(String.raw`(?:${BEFORE})[^\S\n]*${labelPattern(label)}[^\S\n]*(?:${AFTER})`, "u").test(prompt);

/** Whether a list of answers starts with `label`, right behind other words, and goes on to `then`: "Is it high, very high or low?" */
function opensList(prompt: string, label: string, then: string): boolean {
  const start = DENSE.test(label[0]) ? "" : String.raw`(?<![\p{L}\p{N}])`;
  return new RegExp(String.raw`${start}${labelPattern(label)}[^\S\n]*(?:[,/|;，；]|${AND_OR})[^.?!\n。？！]*${then}`, "u").test(prompt);
}

/** Whether a prompt offers a label and a longer one that has it inside, as two answers to choose from. */
const offersBoth = (prompt: string, label: string, longer: string) =>
  offers(prompt, longer) && (offers(prompt.replaceAll(longer, " "), label) || opensList(prompt, label, labelPattern(longer)));

/** The messages in the form of normalizeText, line by line. */
const promptOf = ({ system = "", prompt = "", messages = [] }: CollectedTask) => [system, prompt, ...messages.map((m) => m.content)].join("\n").split("\n").map(normalizeText).join("\n");

/**
 * "spam" also appears in "not spam", and "high" in "very high", so the contains grader would accept the other
 * label. Where both are in use, or the prompt offers both, a reply with the longer one is not accepted. `labels` is
 * where to look for them: every answer known for this traffic, also those of prompts that are not in `answered`.
 */
export function tellLabelsApart(answered: Answered[], labels: Label[]): void {
  // By normalised label: how it is written, the negated labels made from it, and per kind and model the prompts it answers.
  const texts = new Map<string, string>();
  const inUse = new Map<string, Set<string>>();
  const negations = new Map<string, Set<string>>();
  const uses = new Map<string, { category: string; prompts: Map<string, Set<string>> }>();
  for (const { id, category, expected, by } of labels) {
    if (typeof expected !== "string") continue;
    const label = normalizeText(expected);
    if (!texts.has(label)) texts.set(label, expected);
    inUse.set(category, (inUse.get(category) ?? new Set()).add(label));
    const plain = NEGATED.exec(label)?.slice(1).find(Boolean);
    if (plain) negations.set(plain, (negations.get(plain) ?? new Set()).add(label));
    const key = JSON.stringify([category, by]);
    const { prompts } = uses.get(key) ?? { prompts: new Map<string, Set<string>>() };
    uses.set(key, { category, prompts: prompts.set(label, (prompts.get(label) ?? new Set()).add(id)) });
  }
  // "Paris, France" is a fuller answer than "Paris", not another one, so both have to be labels. And they have to
  // be labels of one model: "High" from one and "High priority" from another may well mean the same.
  const longer = new Map<string, Set<string>>();
  const inKind = (category: string, label: string) => JSON.stringify([category, label]);
  for (const { category, prompts } of uses.values()) {
    const known = [...prompts].filter(([, ids]) => ids.size >= LABEL_PROMPTS).map(([label]) => label);
    for (const label of known) {
      const others = known.filter((other) => other !== label && other.includes(label) && containsPhrase(other, label));
      if (others.length) longer.set(inKind(category, label), new Set([...(longer.get(inKind(category, label)) ?? []), ...others]));
    }
  }

  for (const { task, reply } of answered) {
    const given = task.grader === "contains" ? undefined : task.grader;
    if (typeof task.expected !== "string" || (given && given.kind !== "contains")) continue;
    const label = normalizeText(task.expected);
    const prompt = promptOf(task);
    const denied = ["not ", "non-", "non ", "no ", "nicht ", "nao ", "не ", "不"].map((no) => no + label);
    const offered = [
      ...denied.filter((other) => offers(prompt, other)),
      ...[...(inUse.get(task.category) ?? [])].filter((other) => other !== label && other.includes(label) && containsPhrase(other, label) && offersBoth(prompt, label, other)),
    ];
    const others = new Set([...(given?.none ?? []), ...[...(negations.get(label) ?? []), ...(longer.get(inKind(task.category, label)) ?? []), ...offered].map((other) => texts.get(other) ?? other)]);
    if (others.size === (given?.none ?? []).length) continue;
    const grader = onlyPhrase(task.expected, [...others]);
    if (gradesRight({ expected: task.expected, grader }, reply)) task.grader = grader;
  }
}

/** Whether the grader of a task accepts a reply. Collected tasks hold no code, which is all that grading needs more for. */
const accepts = (task: CollectedTask, reply: string) => gradeWith(taskOf({ expected: task.expected, grader: task.grader }), reply, () => ({ passed: 0, total: 1, failures: [] })).correct;

/** An answer in words or a number, as opposed to a JSON object or the letter of a choice. */
const plainAnswer = ({ expected, grader }: CollectedTask) =>
  (typeof expected === "string" || typeof expected === "number") && !(typeof grader === "object" && grader.kind === "choice") ? expected : null;

/** Words next to a number that make another amount, a time or a date of it, in the form of normalizeText. */
const NOT_A_UNIT =
  /^(?:k|b|bn|mn|tn|mio|mrd|lakh|crore|dozen|hundred|thousand|mil|(?:mi|bi|tri)l(?!es?$|limet|ligram|lilit)\p{L}+|am|pm|bc|bce|ad|ce|st|nd|rd|th|or|and|to|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}*)$/u;
const UNIT =
  /^(?:\p{L}{1,3}|percent|degrees|celsius|fahrenheit|(?:kilo|centi|milli)?(?:met(?:er|re)|gram|lit(?:er|re))s?|miles?|feet|inches|pounds?|ounces?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|dollars?|euros?)$/u;

/** Whether an answer is this number with nothing but a unit or a currency: "42 km", "USD 1,250.00", but not "42 million" or "42 BC". */
function isAmount(text: string, amount: number, prompt: string): boolean {
  const m = /^(?:(?:[Aa]bout|[Aa]round|[Aa]pproximately|[Rr]oughly|ca\.?|[~≈])\s*)?(\p{Sc}|[A-Z]{3}(?=\s))?\s*([-−–+]?[\d.,]*\d)(\s*)([^\d]*)$/u.exec(text.trim());
  if (!m || numberAnswer(m[2])?.expected !== amount || NOT_A_UNIT.test(normalizeText(m[1] ?? ""))) return false;
  const [, currency, , space, rest] = m;
  const units = rest.match(/\p{L}+/gu) ?? [];
  // "4.2M", "$5 m" and "5 T" are millions and trillions, "5 m" a length.
  if (/^[mt]$/i.test(units[0] ?? "") && (!space || currency || /[MT]/.test(rest))) return false;
  return /^[\p{L}\s%‰°\p{Sc}/²³.]*$/u.test(rest) && units.length <= 2 && units.map(normalizeText).every((u) => !NOT_A_UNIT.test(u) && (UNIT.test(u) || containsPhrase(prompt, u)));
}

const CHANGES_ANSWER = /^(?:or|and|but|not|to|if|unless|until|with|without|except|only|pending|too|in|at|on|by|\p{L}+ly)$/u;

/**
 * The words with which a longer answer only goes on, as "High priority" does after "High", or null. What comes first can
 * change an answer in any language ("very high", "nicht relevant"), and so can names, numbers and what is behind a comma.
 */
function wordsAfter(long: string, short: string): string[] | null {
  if (!long.toLowerCase().startsWith(short.toLowerCase())) return null;
  const more = /^(?:\s+\p{Ll}+){1,2}$/u.exec(long.slice(short.length));
  const words = more?.[0].trim().split(/\s+/) ?? [];
  return words.length && !words.some((w) => CHANGES_ANSWER.test(w)) ? words : null;
}

/** Whether the shorter of two wordings is enough of an answer: the prompt offers it, or already has the words it leaves out. */
function isEnough(short: string, long: string, more: string[], prompt: string): boolean {
  const [label, longer, words] = [normalizeText(short), normalizeText(long), more.map(normalizeText)];
  if (!containsPhrase(prompt, longer)) return offers(prompt, label) || opensList(prompt, label, "") || words.every((w) => containsPhrase(prompt, w));
  const rest = prompt.replaceAll(longer, " ");
  // "High" does for one of "high priority, medium priority, low priority".
  return offers(prompt, longer) ? words.every((w) => containsPhrase(rest, w)) && !containsPhrase(rest, label) : offers(rest, label);
}

/**
 * Compares what the app was told with what a reference model says to the same prompts, both told apart from the other
 * labels already. The answer of the reference is the expected one, unless it is what the app was told with a unit or a
 * word of the question behind it: a model that says "High" is as right as one that says "High priority".
 */
export function settle(app: Answered[], reference: Answered[]): { tasks: CollectedTask[]; agreed: number } {
  const own = new Set(reference.map(({ task }) => labelKey(task)));
  let agreed = 0;
  const tasks = reference.map(({ task, reply }, i) => {
    const other = app[i];
    const [ours, theirs] = [plainAnswer(other.task), plainAnswer(task)];
    const prompt = promptOf(task);
    let same: boolean;
    let shorter = false;
    // A reply may name the other answer on the way to its own, so what was taken from it is compared where that says enough.
    if (ours === null || theirs === null) same = accepts(other.task, reply) || accepts(task, other.reply);
    else if (typeof ours === "number" && typeof theirs === "number") same = accepts(task, String(ours));
    else if (typeof ours === "number") same = shorter = isAmount(String(theirs), ours, prompt);
    else if (typeof theirs === "number") same = isAmount(ours, theirs, prompt);
    else {
      const more = accepts(other.task, theirs) ? wordsAfter(theirs, ours) : null;
      same = !!more || normalizeText(ours) === normalizeText(theirs) || (accepts(task, ours) && !!wordsAfter(ours, theirs));
      // A model that says "High" to one prompt and "High priority" to another may mean two things by them.
      shorter = !!more && !own.has(labelKey(other.task)) && isEnough(ours, theirs, more, prompt);
    }
    if (same) agreed++;
    if (!shorter) return task;
    const { expected: _e, grader: _g, ...fields } = task;
    void _e;
    void _g;
    return { ...fields, expected: other.task.expected, ...(other.task.grader ? { grader: other.task.grader } : {}) };
  });
  return { tasks, agreed };
}

const labelKey = ({ category, expected }: CollectedTask) => JSON.stringify([category, typeof expected === "string" ? normalizeText(expected) : expected]);

function idFor(chat: string, taken: Set<string>): string {
  // Two salted 32-bit hashes: one alone would clash about once in 100,000 prompts.
  const base = `log-${[chat, `chat ${chat}`].map((s) => hashString(s).toString(36).padStart(7, "0")).join("")}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Up to `limit` candidates, taking turns between kinds so a rare kind is not crowded out. Keeps their order. */
function spread(candidates: Answered[], limit: number): Answered[] {
  const byKind = new Map<string, Answered[]>();
  for (const c of candidates) {
    const group = byKind.get(c.task.category);
    if (group) group.push(c);
    else byKind.set(c.task.category, [c]);
  }
  const chosen = new Set<Answered>();
  for (let round = 0; chosen.size < limit && chosen.size < candidates.length; round++) {
    for (const group of byKind.values()) if (chosen.size < limit && round < group.length) chosen.add(group[round]);
  }
  return candidates.filter((c) => chosen.has(c));
}

/**
 * Tasks from recorded traffic, newest first, at most `limit` (default 50) spread over the kinds.
 * One per prompt, with the newest reply that can be checked, which `replies` has in the same
 * order. `labels` has the answers of all of them, also those over the limit. Every record that gave no task is counted in `skipped` under
 * one plain reason, most common first.
 */
export function collectTasks(records: TrafficRecord[], opts: { limit?: number } = {}): { tasks: CollectedTask[]; replies: string[]; labels: Label[]; skipped: { reason: string; count: number }[] } {
  const { limit = 50 } = opts;
  const counts = new Map<string, number>();
  const skip = (reason: string, n = 1) => n > 0 && counts.set(reason, (counts.get(reason) ?? 0) + n);

  const candidates: Answered[] = [];
  const labels: Label[] = [];
  const prompts = new Set<string>();
  const ids = new Set<string>();
  // Reversed before the stable sort, so of two records at the same time the later one counts as newer.
  for (const r of [...records].reverse().sort((a, b) => b.at - a.at)) {
    if (!r.ok || r.cancelled) {
      skip(WHY.failed);
      continue;
    }
    if (!Array.isArray(r.messages) || typeof r.reply !== "string") {
      skip(Array.isArray(r.messages) ? WHY.noReply : WHY.notRecorded);
      continue;
    }
    const chat = r.messages;
    const key = JSON.stringify(chat);
    const answer = !canAskAgain(chat) ? WHY.notChat : prompts.has(key) ? WHY.repeat : answerOrReason(r.reply, chat);
    if (typeof answer === "string") {
      skip(answer);
      continue;
    }
    prompts.add(key);
    const id = idFor(key, ids);
    ids.add(id);
    const category = r.kind?.trim() || "unsorted";
    candidates.push({ task: { id, category, ...promptFields(chat), ...answer }, reply: r.reply });
    labels.push({ id, category, expected: answer.expected, by: r.servedModel ?? r.target ?? "" });
  }

  const chosen = spread(candidates, limit);
  tellLabelsApart(chosen, labels);
  skip(`over the limit of ${limit} tasks`, candidates.length - chosen.length);
  return {
    tasks: chosen.map((c) => c.task),
    replies: chosen.map((c) => c.reply),
    labels,
    skipped: [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}

/** A tasks file: one task per line. */
export const toJsonl = (tasks: CollectedTask[]): string => tasks.map((t) => `${JSON.stringify(t)}\n`).join("");
