import { SUITES } from "@/lib/bench/suites";

/** Writing without spaces between words, where a character is a word or most of one, and Korean. */
export const DENSE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Longest text the classifier reads. */
const MAX_CHARS = 4000;
/** What the system prompt may take of it when the user's message is long too. */
const MAX_SYSTEM_CHARS = 1000;

/** Keep the start and the end: in a long prompt the instruction sits at one of the two. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max * 2) / 3);
  // A cut can split a pair of surrogates (an emoji); drop the half that is left.
  return `${text.slice(0, head).replace(/[\uD800-\uDBFF]$/, "")}\n${text.slice(text.length - (max - head - 1)).replace(/^[\uDC00-\uDFFF]/, "")}`;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * The text a prompt is classified by: the system or developer text and the last user message,
 * at most 4000 characters. Learning and live requests both use it, so they see the same thing.
 */
export function promptText(messages: { role: string; content: unknown }[]): string {
  const system = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => textOf(m.content).trim())
    .filter(Boolean)
    .join("\n");
  const user = textOf(messages.findLast((m) => m.role === "user")?.content).trim();
  if (!system || !user) return clip(system || user, MAX_CHARS);
  // The user's message matters more, so a long system prompt only gets the room it leaves.
  const forSystem = clip(system, Math.max(MAX_SYSTEM_CHARS, MAX_CHARS - 1 - user.length));
  return `${forSystem}\n${clip(user, MAX_CHARS - 1 - forSystem.length)}`;
}

const BUILT_IN = new Set(SUITES.map((s) => s.id));

/** The hard and rephrase sets mix kinds of task, so theirs comes from the category. */
const MIXED: Record<string, Map<string, string>> = {
  hard: new Map([
    ["computation", "math"],
    ["logic-grid", "reasoning"],
    ["tracking", "reasoning"],
    ["calendar", "reasoning"],
    ["hard-code", "code"],
    ["strict-format", "instruction"],
    ["aggregation", "extraction"],
  ]),
  rephrase: new Map([
    ["fact", "knowledge"],
    ["arithmetic", "math"],
    ["word-problem", "math"],
    ["geometry", "math"],
    ["logic", "reasoning"],
  ]),
};

/** Which kind of task this is: the category of your own tasks, the task set of the built-in ones. */
export function kindOf(task: { suiteId: string; category: string }): string {
  if (!BUILT_IN.has(task.suiteId)) return task.category?.trim() || "custom";
  const mixed = Object.hasOwn(MIXED, task.suiteId) ? MIXED[task.suiteId] : null;
  return mixed ? (mixed.get(task.category) ?? task.suiteId) : task.suiteId;
}
