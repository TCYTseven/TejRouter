import { retryAfterMs } from "@/lib/bench/engine";
import { estimateCostUsd } from "@/lib/pricing";
import { asText, routedModel, type RouterTarget } from "@/lib/providers/openai";
import { classify } from "@/lib/routes/classify";
import { routeFor } from "@/lib/routes/routes-file";
import { formatTarget, parseTarget } from "@/lib/routes/targets";
import { DENSE, promptText } from "@/lib/routes/text";
import type { RoutesFile } from "@/lib/routes/types";
import type { Usage } from "@/lib/types";
import { callAsChat, cannotHonour, isTextOnly, messageTexts, networkError, plainMessages, RouterError, streamOf, stringsIn, type ChatBody } from "./adapt";
import { DONE, readEvents, sseData, type EventReader, type SseEvent } from "./sse";
import type { FailedAttempt, RouteReason, TrafficRecord } from "./types";

/**
 * The gateway behind `tejrouter serve`: an OpenAI-compatible endpoint that sends each request where
 * the routes say, moves on to the fallbacks when a target fails, and records what happened. It is
 * web-standard Request in, Response out; lib/gateway/http.ts puts it on a port.
 */

export interface GatewayOptions {
  routes: RoutesFile;
  /** Key, base URL and default model of a router, or null for one that does not exist. */
  resolve: (providerId: string) => RouterTarget | null;
  /** Transport for routers that do not bring their own; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Longest wait for the start of a reply, and then for each next part of it. */
  timeoutMs?: number;
  /** Put prompts and replies in the records. */
  record?: boolean;
  /** Refuse new requests once this much was spent. */
  maxSpendUsd?: number;
  /** When set, callers must send it as a bearer token. */
  apiKey?: string | null;
  /** Called once per chat request, when it is over. */
  onRecord?: (r: TrafficRecord) => void;
  now?: () => number;
}

export interface GatewayStatus {
  /** Chat requests taken so far, and how many of them were answered in full. */
  requests: number;
  answered: number;
  /** What the replies cost, with a guess for those that ended before their cost was known. */
  spentUsd: number;
  maxSpendUsd: number | null;
  /** Targets that are tried last for now, because they failed. */
  coolingDown: { target: string; forMs: number }[];
}

export interface Gateway {
  handle(req: Request): Promise<Response>;
  status(): GatewayStatus;
}

const DEFAULT_TIMEOUT_MS = 120_000;
/** How long a rate-limited target rests when it does not say, and at most. */
const RATE_LIMIT_REST_MS = 5_000;
const MAX_REST_MS = 60_000;
/** A target that failed this often in a row rests this long. */
const FAILURES_BEFORE_REST = 3;
const FAILURE_REST_MS = 30_000;
/** How long the end of a finished stream may take before its connection is given up. */
const DRAIN_MS = 1_000;
/** For guessing at the tokens of a reply that ended before the router counted them. */
const CHARS_PER_TOKEN = 4;

const STOPPED = "The router stopped in the middle of its reply";
const SUPPORTED = "TejRouter serves POST /v1/chat/completions and GET /v1/models.";

/* eslint-disable @typescript-eslint/no-explicit-any */

function json(status: number, body: unknown, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

/** An error in the shape OpenAI clients read. */
export function errorResponse(status: number, message: string, type: string, code: string, headers?: HeadersInit): Response {
  return json(status, { error: { message, type, code } }, headers);
}

/** Kinds and model ids are user text; headers hold only Latin-1. decodeURIComponent gives the text back. */
export function headerText(text: string): string {
  return text.toWellFormed().replace(/[^\x20-\x7e]+|%|^ +| +$/g, encodeURIComponent);
}

/** Takes the same time wherever the two differ. */
function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

const clip = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max)}...` : text);
const duration = (ms: number) => (ms < 1000 ? `${ms} ms` : `${ms / 1000} s`);

/** Hides a router's key in what it says: some proxies repeat the request, headers and all, in their errors. */
type Mask = (text: string) => string;

/** A shorter key is a placeholder, for a router that needs none, and would turn up inside ordinary words. */
const MIN_KEY_CHARS = 8;

function maskOf(target: RouterTarget | null): Mask {
  const key = target?.apiKey;
  if (!key || key.length < MIN_KEY_CHARS) return (text) => text;
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  // JSON has several ways to write a character: some routers send "/" as "\/", others "+" as "\u002B".
  const written = key.split("").map((c) => {
    const ways = [c, JSON.stringify(c).slice(1, -1), `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`, ...(c === "/" ? ["\\/"] : [])];
    return `(?:${[...new Set(ways)].map(literal).join("|")})`;
  });
  const pattern = new RegExp(written.join(""), "gi");
  return (text) => text.replace(pattern, "***");
}

/** Something that went wrong with a call. */
interface Problem {
  status: number | null;
  /** For the caller. */
  error: string;
  /** The error without the router's own words, when it has some: they may quote the prompt. */
  brief?: string;
  /** Those words, further than `error` shows them: a quote may start just before the cut. */
  said?: string;
  /** How long the target asks to be left alone, at most a minute. */
  restMs?: number;
}

/** A router's 400 or 422, to hand on to the caller. */
interface Refusal {
  status: number;
  text: string;
  isJson: boolean;
  headers: Headers;
}

const isBadRequest = (status: number | null): status is 400 | 422 => status === 400 || status === 422;

/** What a 400 can be about, by the words routers use for it. The first match counts. */
const ABOUT = {
  /** What the prompt says. Another router should not be asked the same thing. */
  prompt: /content[ _-]?(policy|filter|management)|(usage|safety) polic|policy[ _]violation|invalid[ _]prompt|guardrail|moderation|flagged/i,
  /** The key or the credits this router was called with, which the caller cannot do anything about. */
  account: new RegExp(
    [
      "api[ _]key (is |has )?(not valid|invalid|expired)|(invalid|incorrect|expired)[ _](x-)?api[ _-]?key",
      "credit balance is too low|insufficient[ _](quota|credits|balance)|budget[ _](has been )?exceeded|usage limits?\\b|billing[ _]hard[ _]limit",
      "(organization|account) (is|has been) (disabled|deactivated|suspended)",
    ].join("|"),
    "i",
  ),
  /** The model, which the routes chose: it does not exist (any more), or the prompt is longer than it can take. */
  target: new RegExp(
    [
      "not a valid model|(invalid|unknown|unsupported|no such)[ _]model|model[ _]not[ _](found|available|supported)",
      "model\\b.{0,100}\\b(not exist|not found|not available|not supported|isn.t supported|decommissioned|deprecated|retired|removed)",
      "model identifier is invalid|not work with the specified model|llm provider not provided|模型不存在",
      "context[ _](length|window|size|limit)|(prompt|input) is too long|maximum (prompt|model) length|model token limit|input token count|too many tokens",
      "must have less than \\d+ tokens|inputs\\W+tokens\\b.{0,40}\\bmust be",
    ].join("|"),
    "i",
  ),
};

/**
 * Words that say nothing about what went wrong: Python servers go on with the input an error is about, Bedrock starts each
 * message with "The model", and Groq explains the longest reply an app can ask for with the context window.
 */
const withoutFrame = (said: string) =>
  said
    .replace(/(?:['"]input['"]\s*:|\binput_value=|, value: )[^]*/, "")
    .replace("The model returned the following errors:", "")
    .replace(/`\w+` is less than the `context_window`/, "");

/** What the router says itself in an error, or in the body it came in. The rest may repeat the prompt, which can be about models too. */
function saidIn(e: any): string {
  if (typeof e === "string") {
    try {
      const inside = JSON.parse(e);
      if (typeof inside === "object") return saidIn(inside);
    } catch {
      // Not JSON: the text itself is the message.
    }
    return withoutFrame(e);
  }
  if (Array.isArray(e)) return e.map(saidIn).join("\n");
  if (!e || typeof e !== "object") return "";
  const field = e.param ?? (Array.isArray(e.loc) ? e.loc.at(-1) : null);
  const own = [e.code, e.type, e.message, e.msg].filter((v) => typeof v === "string").map(withoutFrame);
  return [field === "model" ? "invalid model" : "", ...own, ...[e.error, e.detail, e.metadata?.raw].map(saidIn)].join("\n");
}

function aboutWhat(e: any): keyof typeof ABOUT | null {
  const said = saidIn(e);
  return (["prompt", "account", "target"] as const).find((what) => ABOUT[what].test(said)) ?? null;
}

/** Adds the kind of error to a brief, which routers give as a code or type such as "invalid_request_error". */
function briefly(what: string, e: any): string {
  const kind = [e?.code, e?.type].find((v) => typeof v === "string" && /^[a-z][\w.-]{0,59}$/i.test(v));
  return kind ? `${what} ${kind}` : what;
}

/** A router's words, cut to a length that fits in a log. */
const inWords = (said: string) => ({ error: clip(said), said: said.slice(0, 500) });

/** The error a router reported inside a 200 reply or a stream, or null. */
function errorIn(reply: any, mask: Mask): Problem | null {
  const e = reply?.error ?? reply?.choices?.[0]?.error;
  if (!e) return null;
  const code = Number(e.code ?? e.status);
  const said = asText(e.message ?? e, Infinity) ?? "unknown error";
  const kind = `${e.code} ${e.type}`;
  const about = aboutWhat(e);
  // "The content filter timed out" is a fault of the server.
  const isRefusal = !/server|internal|api_error|overloaded|unavailable|timeout/i.test(kind) && (about === "prompt" || about === "target" || (about === null && /invalid_request/i.test(kind)));
  const status = code >= 400 && code <= 599 ? code : /rate.?limit/i.test(kind) ? 429 : isRefusal ? 400 : null;
  return { status, ...inWords(mask(said)), brief: briefly(status ? `error ${status}` : "error", e) };
}

/** What a failed HTTP reply says, without the markup of an error page. */
function httpError(status: number, text: string): Problem {
  let said = text.trim().startsWith("<") ? "" : text.trim();
  let body: any = null;
  try {
    body = JSON.parse(text);
    // Google puts its errors in a list.
    if (Array.isArray(body) && body.length === 1) body = body[0];
    said = asText(body?.error?.message ?? body?.error ?? body?.message ?? body?.detail, Infinity) ?? JSON.stringify(body);
  } catch {
    // Not JSON: the text itself is the message.
  }
  return { status, ...inWords(`HTTP ${status}${said ? `: ${said}` : ""}`), brief: briefly(`HTTP ${status}`, body?.error ?? body) };
}

/** An error that shares this many letters and digits in a row with the prompt is quoting it. */
const QUOTE_LENGTH = 12;
/** The same for writing where a character is a word or most of one, and how many of them have to be such characters. */
const DENSE_QUOTE_LENGTH = 6;
const DENSE_IN_QUOTE = 4;
/** Looking through a longer prompt would hold up every other request. */
const MAX_SEARCHED_CHARS = 250_000;

/** The words of a text, the same whether or not it was put in JSON or HTML on the way. */
function wordsOf(text: string): string[] {
  const plain = text
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\[nrt]|&(?:#\d+|#x[0-9a-f]+|[a-z]+);/gi, " ");
  return plain.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Tells whether an error may repeat part of the messages, whatever happened to line breaks, quotes and spaces on the way. */
function quoteFinder(messages: unknown[]): (error: string) => boolean {
  /** Prepared at the first error, as most requests have none. Null when the prompt is too long. */
  let prompt: { long: string[]; short: RegExp[] } | null | undefined;
  const prepare = () => {
    const texts = stringsIn(messages);
    if (texts.reduce((n, t) => n + t.length, 0) > MAX_SEARCHED_CHARS) return null;
    const parts = texts.map(wordsOf).map((words) => {
      const letters = words.join("");
      const dense = DENSE.test(letters);
      return { words, letters, isLong: letters.length >= (dense ? DENSE_QUOTE_LENGTH : QUOTE_LENGTH), isShort: letters.length > (dense ? 1 : 3) };
    });
    return {
      long: parts.filter((p) => p.isLong).map((p) => p.letters),
      // A short text has to be there as a whole and on its own. One of a few letters would be found in any error.
      short: parts.filter((p) => p.isShort && p.letters.length < QUOTE_LENGTH).map((p) => new RegExp(`(?<![a-z0-9])${p.words.join(" ")}(?![a-z0-9])`, "i")),
    };
  };
  return (error) => {
    if (prompt === undefined) prompt = prepare();
    if (!prompt) return true;
    const words = wordsOf(error);
    const [spaced, said] = [words.join(" "), words.join("")];
    if (prompt.short.some((text) => text.test(spaced))) return true;
    for (let i = 0; i < said.length; i++) {
      const dense = said.slice(i, i + DENSE_QUOTE_LENGTH).match(new RegExp(DENSE, "gu"))?.length ?? 0;
      const length = dense >= DENSE_IN_QUOTE ? DENSE_QUOTE_LENGTH : QUOTE_LENGTH;
      const piece = said.slice(i, i + length);
      if (piece.length === length && prompt.long.some((text) => text.includes(piece))) return true;
    }
    return false;
  };
}

/** What a reply says about itself, gathered from one JSON body or from the chunks of a stream. */
class Meter {
  model: string | null = null;
  usage: Usage = { promptTokens: null, completionTokens: null, totalTokens: null };
  cost: number | null = null;
  finish: string | null = null;
  text = "";
  /** The reply holds something besides text, such as a tool call. */
  mixed = false;
  /** Length of all that was written, in every choice. */
  chars = 0;
  /** The choices (`n`) seen so far, and whether each has ended. */
  private readonly choices = new Map<number, boolean>();

  constructor(private readonly keepText: boolean) {}

  /** Every choice that was started has ended. */
  get complete(): boolean {
    return this.choices.size > 0 && [...this.choices.values()].every(Boolean);
  }

  read(reply: any): void {
    this.model = asText(reply.model) ?? this.model;
    const u = reply.usage;
    if (u && typeof u === "object") {
      const count = (v: unknown) => (typeof v === "number" ? v : null);
      this.usage = { promptTokens: count(u.prompt_tokens), completionTokens: count(u.completion_tokens), totalTokens: count(u.total_tokens) };
      this.cost = count(u.cost) ?? count(u.total_cost) ?? this.cost;
    }
    if (Array.isArray(reply.choices)) reply.choices.forEach((c: any, i: number) => c && this.readChoice(c, c.index ?? i));
  }

  private readChoice(choice: any, index: number): void {
    const finish = asText(choice.finish_reason);
    this.choices.set(index, finish != null || this.choices.get(index) === true);
    const said = choice.delta ?? choice.message ?? {};
    const calls = Array.isArray(said.tool_calls) ? said.tool_calls : [];
    for (const t of [said.content, said.refusal, said.reasoning ?? said.reasoning_content, ...calls.map((c: any) => c?.function?.arguments)]) {
      if (typeof t === "string") this.chars += t.length;
    }
    if (index !== 0) return;
    this.finish = finish ?? this.finish;
    if (this.keepText && typeof said.content === "string") this.text += said.content;
    if (calls.length || said.function_call || said.audio) this.mixed = true;
  }
}

/** Whether a chunk carries part of an answer. The first one often only names the role, before any work is done. */
function hasOutput(chunk: any): boolean {
  if (!Array.isArray(chunk?.choices)) return false;
  return chunk.choices.some((c: any) => {
    if (c?.finish_reason) return true;
    const said = c?.delta ?? c?.message ?? {};
    return Object.keys(said).some((k) => k !== "role" && said[k] != null && said[k] !== "" && said[k].length !== 0);
  });
}

const isUsageOnly = (chunk: any) => Boolean(chunk?.usage) && !chunk.choices?.length;

/** One call to a target. Every wait on it is limited, and it can be called off. */
class UpstreamCall {
  private readonly ac = new AbortController();
  readonly signal = this.ac.signal;
  events: EventReader | null = null;

  abort(reason: unknown = new Error("The caller hung up.")): void {
    this.ac.abort(reason);
    this.events?.cancel();
  }

  /** Settles with the work, or rejects when it takes too long or the call is aborted, whatever the work does then. */
  within<T>(work: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const settled = () => {
        clearTimeout(timer);
        this.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        settled();
        reject(this.signal.reason);
      };
      const timer = setTimeout(() => this.abort(new Error(`timed out after ${duration(ms)}`)), ms);
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener("abort", onAbort);
      work.then(
        (value) => (settled(), resolve(value)),
        (error) => (settled(), reject(error)),
      );
    });
  }
}

/** Another target may answer. `skipped` ones were never called: they are not set up, or cannot take this request. */
type Failed = Problem & { type: "failed"; skipped?: "setup" | "request"; refusal?: Refusal; outOfOrder?: boolean };
/** The router says the request itself is wrong, so another target would not help. */
type Refused = Problem & { type: "refused"; refusal: Refusal };

type Outcome =
  | Failed
  | Refused
  | { type: "whole"; text: string; meter: Meter; headers: Headers }
  | { type: "stream"; held: SseEvent[]; events: EventReader; meter: Meter; headers: Headers };

/**
 * What an error means for the request. A 400 or 422 says that the request is wrong, and goes back to the
 * caller. But the caller chose neither the model nor the router's account: when the error is about one of
 * those, the next target may well answer.
 */
function judge(problem: Problem, sent: Omit<Refusal, "status">, pinned: boolean): Failed | Refused {
  const { status } = problem;
  if (!isBadRequest(status)) return { type: "failed", ...problem };
  const about = aboutWhat(sent.text);
  if (about === "account") return { type: "failed", ...problem, outOfOrder: true };
  const refusal = { status, ...sent };
  return !pinned && about === "target" ? { type: "failed", ...problem, refusal } : { type: "refused", ...problem, refusal };
}

/** The same for an error inside a reply that did not fail as such. */
function judgeReply(reply: any, headers: Headers, mask: Mask, pinned: boolean): Failed | Refused | null {
  const problem = errorIn(reply, mask);
  return problem && judge(problem, { text: mask(JSON.stringify({ error: reply.error ?? reply.choices[0].error })), isJson: true, headers }, pinned);
}

export function createGateway(opts: GatewayOptions): Gateway {
  const { routes } = opts;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const kinds = [...new Set([...Object.keys(routes.routes), ...Object.keys(routes.classifier?.kinds ?? {})])];
  const health = new Map<string, { failures: number; restUntil: number; restedAt: number }>();
  let requests = 0;
  let answered = 0;
  let spentUsd = 0;

  function status(): GatewayStatus {
    const at = now();
    const coolingDown = [...health].filter(([, h]) => h.restUntil > at).map(([target, h]) => ({ target, forMs: h.restUntil - at }));
    return { requests, answered, spentUsd, maxSpendUsd: opts.maxSpendUsd ?? null, coolingDown };
  }

  function noteFailure(name: string, failure: Problem & { outOfOrder?: boolean }): void {
    // The target works: it is this request that it cannot take.
    if (isBadRequest(failure.status) && !failure.outOfOrder) return;
    const h = health.get(name) ?? { failures: 0, restUntil: 0, restedAt: 0 };
    const rest = (ms: number) => {
      h.restUntil = Math.max(h.restUntil, now() + ms);
      h.restedAt = now();
    };
    if (failure.status === 429) rest(failure.restMs ?? RATE_LIMIT_REST_MS);
    else if (++h.failures >= FAILURES_BEFORE_REST) rest(FAILURE_REST_MS);
    health.set(name, h);
  }

  function noteSuccess(name: string, triedAt: number): void {
    const h = health.get(name);
    if (!h) return;
    // A reply that was under way when the target was sent to rest does not say that it is back.
    if (triedAt < h.restedAt) h.failures = 0;
    else health.delete(name);
  }

  /** The targets to try, resting ones last. */
  function inOrder(route: { to: string; fallbacks: string[] }): string[] {
    const targets = [...new Set([route.to, ...route.fallbacks])];
    const resting = (t: string) => (health.get(t)?.restUntil ?? 0) > now();
    return [...targets.filter((t) => !resting(t)), ...targets.filter(resting)];
  }

  /** Where a request goes, from the model name the caller sent. */
  function choose(asked: string, messages: any[]): { targets: string[]; kind: string | null; reason: RouteReason } | { unknown: string } {
    if (["", "auto", "tejrouter", "tejrouter/auto"].includes(asked)) {
      const kind = routes.classifier ? classify(routes.classifier, promptText(messages)).kind : null;
      const route = kind == null ? null : routeFor(routes, kind);
      return { targets: inOrder(route ?? routes.default), kind, reason: route ? "recognised" : "default" };
    }
    if (asked.startsWith("tejrouter/")) {
      const kind = asked.slice("tejrouter/".length);
      if (!kinds.includes(kind)) {
        return { unknown: `The routes have no kind "${clip(kind)}". ${kinds.length ? `Kinds: ${kinds.join(", ")}.` : 'They have no kinds at all: use the model "tejrouter/auto".'}` };
      }
      const route = routeFor(routes, kind);
      return { targets: inOrder(route ?? routes.default), kind, reason: route ? "named" : "default" };
    }
    try {
      return { targets: [formatTarget(parseTarget(asked))], kind: null, reason: "pinned" };
    } catch {
      const example = /^[^=\s]+$/.test(asked) ? clip(asked) : "openai/gpt-4o-mini";
      return { unknown: `The model "${clip(asked)}" is not known here. Use "tejrouter/auto" to follow the routes, or name a router and a model, such as "openrouter=${example}".` };
    }
  }

  /** The first part of a target's reply: enough to know that it answers. */
  async function firstReply(res: Response, wantsStream: boolean, call: UpstreamCall, mask: Mask, pinned: boolean): Promise<Outcome> {
    const headers = res.headers;
    if (!res.ok) {
      const text = mask(await res.text().catch(() => ""));
      const wait = retryAfterMs(Object.fromEntries(headers), now());
      const problem = { ...httpError(res.status, text), restMs: Math.min(wait ?? RATE_LIMIT_REST_MS, MAX_REST_MS) };
      return judge(problem, { text, isJson: Boolean(headers.get("content-type")?.includes("json")), headers }, pinned);
    }

    const meter = new Meter(Boolean(opts.record));
    if (!wantsStream || !headers.get("content-type")?.includes("event-stream")) {
      const text = await res.text();
      let reply: any;
      try {
        reply = JSON.parse(text);
      } catch {
        return { type: "failed", status: res.status, error: "the reply is not JSON" };
      }
      const problem = judgeReply(reply, headers, mask, pinned);
      if (problem) return problem;
      if (!Array.isArray(reply?.choices) || !reply.choices.length) return { type: "failed", status: res.status, error: "the reply has no choices" };
      if (!wantsStream) {
        meter.read(reply);
        return { type: "whole", text, meter, headers };
      }
      res = streamOf(reply);
    }

    // Everything up to the first part of the answer is held back, so a target that fails before it
    // leaves no trace in what the caller gets.
    const events = (call.events = readEvents(res.body!));
    const held: SseEvent[] = [];
    for (;;) {
      const event = await events.next();
      if (!event || event.data === DONE) return { type: "failed", status: res.status, error: "the stream ended without an answer" };
      const problem = judgeReply(event.json, headers, mask, pinned);
      if (problem) return problem;
      held.push(event);
      if (event.json) meter.read(event.json);
      if (hasOutput(event.json)) return { type: "stream", held, events, meter, headers };
    }
  }

  async function send(target: RouterTarget, model: string, body: ChatBody, call: UpstreamCall): Promise<Response> {
    const transport = target.fetch ?? opts.fetch ?? fetch;
    if (isTextOnly(target.spec)) return callAsChat({ ...target, fetch: transport }, model, body, call.signal);
    const wantsStream = body.stream === true;
    const forwarded: ChatBody = { ...body, model };
    if (wantsStream) forwarded.stream_options = { ...(body.stream_options as object | null), include_usage: true };
    if (target.spec.id === "openrouter") forwarded.usage = { ...(body.usage as object | null), include: true };
    return transport(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: wantsStream ? "text/event-stream" : "application/json",
        ...target.spec.headers,
        authorization: `Bearer ${target.apiKey}`,
      },
      body: JSON.stringify(forwarded),
      signal: call.signal,
    }).catch((e) => {
      throw call.signal.aborted ? e : new Error(`Network error: ${networkError(e)}`);
    });
  }

  async function chat(req: Request): Promise<Response> {
    const startedAt = now();
    const { signal } = req;
    const record: TrafficRecord = {
      id: `req-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      at: startedAt,
      asked: "",
      kind: null,
      reason: "default",
      target: null,
      servedModel: null,
      ok: false,
      status: 500,
      stream: false,
      latencyMs: 0,
      firstTokenMs: null,
      promptTokens: null,
      completionTokens: null,
      costUsd: null,
      costSource: null,
      failed: [],
    };
    requests++;

    let call: UpstreamCall | null = null;
    let over = false;
    /** Ends the request, once: later calls change nothing. */
    const finish = (last: Partial<TrafficRecord>) => {
      if (over) return;
      over = true;
      signal.removeEventListener("abort", hangUp);
      Object.assign(record, last, { latencyMs: now() - startedAt });
      if (record.ok) answered++;
      spentUsd += record.costUsd ?? guessUsd();
      try {
        // An async callback is allowed where one returning nothing is expected.
        const logged: unknown = opts.onRecord?.(record);
        if (logged instanceof Promise) logged.catch(() => {});
      } catch {
        // A log that breaks must not break the reply.
      }
    };
    /** `bill` is what the reply cost so far, once there is one. */
    let bill = (): Partial<TrafficRecord> => ({ status: 499 });
    /** About what it cost, for the spend limit: a reply that ends early was still paid for. */
    let guessUsd = () => 0;
    const hangUp = () => {
      finish({ ...bill(), ok: false, cancelled: true });
      call?.abort();
    };
    const refuse = (code: number, message: string, type: string, name: string, headers: HeadersInit = {}, logged = message) => {
      finish({ status: code, error: logged });
      return errorResponse(code, message, type, name, { ...routeHeaders(record), ...headers });
    };

    /** Nobody is left to read this one. */
    const unread = () => new Response(null, { status: 499 });

    signal.addEventListener("abort", hangUp);
    if (signal.aborted) hangUp();

    try {
      let body: ChatBody;
      try {
        body = await req.json();
      } catch (e) {
        // The parser's message quotes the body.
        return refuse(400, `The request body is not valid JSON: ${(e as Error).message}`, "invalid_request_error", "invalid_json", {}, "The request body is not valid JSON.");
      }
      if (over) return unread();
      if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "The request body must be a JSON object.", "invalid_request_error", "invalid_body");
      const { model = "", messages } = body;
      record.stream = body.stream === true;
      if (model !== null && typeof model !== "string") return refuse(400, "`model` must be text.", "invalid_request_error", "invalid_model");
      record.asked = clip(model ?? "");
      if (!Array.isArray(messages) || !messages.length || !messages.every((m) => m && typeof m === "object" && typeof m.role === "string")) {
        return refuse(400, "`messages` must be a list of messages, each with a role and content.", "invalid_request_error", "invalid_messages");
      }
      if (opts.record) {
        const plain = plainMessages(messages);
        if ("messages" in plain) record.messages = plain.messages;
      }

      const choice = choose((model ?? "").trim(), messages);
      if ("unknown" in choice) return refuse(404, choice.unknown, "invalid_request_error", "model_not_found");
      record.kind = choice.kind;
      record.reason = choice.reason;
      if (opts.maxSpendUsd != null && spentUsd >= opts.maxSpendUsd) {
        return refuse(402, `The spend limit of $${opts.maxSpendUsd} is reached. Restart the server or raise --max-spend to go on.`, "insufficient_quota", "spend_limit");
      }

      const quotes = quoteFinder(messages);
      /** An error as the log may have it: with the prompt in it only when prompts are recorded. */
      const forLog = ({ error, brief, said }: Problem) => (opts.record || !brief || !quotes(said ?? error) ? error : `${brief} (message left out: it may repeat part of the prompt)`);
      const headersFor = (from: Headers) => {
        const headers = new Headers(routeHeaders(record));
        for (const h of ["x-request-id", "x-tejrouter-ignored"]) {
          const value = from.get(h);
          if (value) headers.set(h, value);
        }
        return headers;
      };
      /** Passes on a router's refusal as it came. */
      const handOn = (refusal: Refusal, problem: Problem) => {
        finish({ status: refusal.status, error: forLog(problem) });
        const headers = headersFor(refusal.headers);
        headers.set("content-type", refusal.isJson ? "application/json" : "text/plain; charset=utf-8");
        return new Response(refusal.text, { status: refusal.status, headers });
      };

      const failures: Failed[] = [];
      for (const name of choice.targets) {
        const triedAt = now();
        call = new UpstreamCall();
        const { outcome, ...called } = await attempt(name, body, call, choice.reason === "pinned");
        if (over) return unread();

        if (outcome.type === "failed") {
          call.abort();
          failures.push(outcome);
          record.failed.push({ target: name, status: outcome.status, error: forLog(outcome), latencyMs: now() - triedAt });
          if (!outcome.skipped) noteFailure(name, outcome);
          continue;
        }

        record.target = name;
        if (outcome.type === "refused") {
          // It may have come in a stream that the router keeps open.
          call.abort();
          return handOn(outcome.refusal, outcome);
        }

        const headers = headersFor(outcome.headers);
        const { meter } = outcome;
        const servedModel = () => routedModel(meter.model, called.model, called.target!.spec, Object.fromEntries(outcome.headers));
        guessUsd = () => {
          const { promptTokens, completionTokens } = meter.usage;
          const asked = messageTexts(messages).reduce((n, t) => n + t.length, 0) + (body.tools ? JSON.stringify(body.tools).length : 0);
          const usage = { promptTokens: promptTokens ?? asked / CHARS_PER_TOKEN, completionTokens: completionTokens ?? meter.chars / CHARS_PER_TOKEN, totalTokens: null };
          return estimateCostUsd(servedModel() ?? called.model, usage) ?? 0;
        };
        bill = () => {
          const served = servedModel();
          const estimated = estimateCostUsd(served ?? called.model, meter.usage);
          return {
            status: 200,
            servedModel: served,
            promptTokens: meter.usage.promptTokens,
            completionTokens: meter.usage.completionTokens,
            costUsd: meter.cost ?? estimated,
            costSource: meter.cost != null ? "reported" : estimated != null ? "estimated" : null,
          };
        };
        // A reply cut short by its length limit is not one to learn an answer from.
        const reply = () => (record.messages && meter.text && !meter.mixed && (meter.finish ?? "stop") === "stop" ? { reply: meter.text } : {});
        const done = () => {
          noteSuccess(name, triedAt);
          finish({ ...bill(), ...reply(), ok: true });
        };

        if (outcome.type === "whole") {
          done();
          headers.set("content-type", "application/json");
          headers.set("cache-control", "no-store");
          return new Response(outcome.text, { headers });
        }
        record.firstTokenMs = now() - startedAt;
        headers.set("content-type", "text/event-stream; charset=utf-8");
        headers.set("cache-control", "no-cache, no-transform");
        const wantsUsage = (body.stream_options as any)?.include_usage === true;
        const stream = relay(outcome, call, {
          wantsUsage,
          isOver: () => over,
          done,
          broke: (problem) => {
            finish({ ...bill(), ok: false, error: forLog(problem) });
            noteFailure(name, problem);
          },
          hangUp,
          mask: maskOf(called.target),
        });
        return new Response(stream, { headers });
      }
      const refused = failures.find((f) => f.refusal);
      return refused ? handOn(refused.refusal!, refused) : nobodyAnswered(record.failed, failures, refuse);
    } catch (e) {
      return refuse(500, `TejRouter failed: ${e instanceof Error ? e.message : String(e)}`, "internal_error", "internal_error");
    }
  }

  /** Calls one target and waits until it is known whether it answers. */
  async function attempt(name: string, body: ChatBody, call: UpstreamCall, pinned: boolean): Promise<{ outcome: Outcome; model: string; target: RouterTarget | null }> {
    let target: RouterTarget | null = null;
    let model = "";
    const skip = (error: string, skipped: "setup" | "request") => ({ outcome: { type: "failed" as const, status: null, error, skipped }, model, target });
    try {
      const parsed = parseTarget(name);
      target = opts.resolve(parsed.providerId);
      if (!target) return skip("this router is not available", "setup");
      const { spec, apiKey, baseUrl } = target;
      model = parsed.model || target.defaultModel;
      const missing = spec.simulated ? [] : [!apiKey && (spec.keyEnvs[0] ?? "a key"), !baseUrl && (spec.baseUrlEnv || "a base URL"), !model && (spec.modelEnv || "a model")].filter(Boolean);
      if (missing.length) return skip(`not set up: add ${missing.join(" and ")}`, "setup");
      const unmet = isTextOnly(spec) ? cannotHonour(body, spec) : null;
      if (unmet) return skip(`cannot handle ${unmet}`, "request");

      const mask = maskOf(target);
      const work = send(target, model, body, call).then((res) => firstReply(res, body.stream === true, call, mask, pinned));
      return { outcome: await call.within(work, timeoutMs), model, target };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const mask = maskOf(target);
      const reported = e instanceof RouterError && typeof e.reported === "object" ? e.reported : {};
      const outcome = e instanceof RouterError ? judgeReply({ error: { ...reported, message } }, new Headers(), mask, pinned)! : { type: "failed" as const, status: null, ...inWords(mask(message)), brief: "error" };
      return { outcome, model, target };
    }
  }

  /** Passes a stream on as the caller reads it, and ends it properly whatever the router does. */
  function relay(
    { held, events, meter }: Extract<Outcome, { type: "stream" }>,
    call: UpstreamCall,
    on: { wantsUsage: boolean; isOver: () => boolean; done: () => void; broke: (problem: Problem) => void; hangUp: () => void; mask: Mask },
  ): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of held) if (on.wantsUsage || !isUsageOnly(event.json)) controller.enqueue(event.raw);
      },
      async pull(controller) {
        const complete = (last: Uint8Array) => {
          on.done();
          controller.enqueue(last);
          controller.close();
          // The connection can be used again once its reply is read to the end, which is moments away.
          call.within(events.drain(), DRAIN_MS).catch(() => call.abort());
        };
        const fail = (problem: Problem, last = sseData({ error: { message: problem.error, type: "upstream_error", code: "stream_interrupted" } })) => {
          on.broke(problem);
          controller.enqueue(last);
          controller.close();
          call.abort();
        };
        for (;;) {
          let event: SseEvent | null;
          try {
            event = await call.within(events.next(), timeoutMs);
          } catch (e) {
            if (on.isOver()) return controller.error(call.signal.reason);
            if (meter.complete) return complete(sseData(DONE));
            return fail({ status: null, error: `${STOPPED}: ${clip(on.mask(networkError(e)))}`, brief: STOPPED });
          }
          if (on.isOver()) return controller.error(call.signal.reason);
          if (!event) {
            // Some routers leave out the final [DONE]. With a finish_reason missing too, the reply was cut off.
            return meter.complete ? complete(sseData(DONE)) : fail({ status: null, error: `${STOPPED}: the stream ended early` });
          }
          if (event.data === DONE) return complete(event.raw);
          const problem = errorIn(event.json, on.mask);
          if (problem) return fail(problem, (event.json as any).error && on.mask(event.data!) === event.data ? event.raw : undefined);
          if (event.json) meter.read(event.json);
          if (isUsageOnly(event.json) && !on.wantsUsage) continue;
          return controller.enqueue(event.raw);
        }
      },
      cancel: () => on.hangUp(),
    });
  }

  function models(): Response {
    const created = Math.floor((Date.parse(routes.createdAt) || 0) / 1000);
    const targets = [routes.default, ...Object.values(routes.routes)].flatMap((r) => [r.to, ...r.fallbacks]);
    const ids = new Set(["tejrouter/auto", ...kinds.map((k) => `tejrouter/${k}`), ...targets]);
    return json(200, { object: "list", data: [...ids].map((id) => ({ id, object: "model", created, owned_by: "tejrouter" })) });
  }

  async function handle(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    const path = pathname.replace(/\/+$/, "").replace(/^\/v1(?=\/|$)/, "") || "/";
    const isGet = req.method === "GET" || req.method === "HEAD";
    const bearer = /^Bearer +(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    const allowed = !opts.apiKey || sameText(bearer.trim(), opts.apiKey);

    if (path === "/" && isGet) {
      return new Response("TejRouter is running. Point an OpenAI client at /v1 here and use the model tejrouter/auto.\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (path === "/health" && isGet) return json(200, { status: "ok", ...(allowed ? status() : {}) });
    if (!allowed) {
      return errorResponse(401, "This server needs its key: send it as \"Authorization: Bearer <key>\".", "authentication_error", "invalid_api_key", { "www-authenticate": "Bearer" });
    }
    const expected = path === "/chat/completions" ? "POST" : path === "/models" ? "GET" : null;
    if (!expected) return errorResponse(404, `${clip(pathname)} is not supported. ${SUPPORTED}`, "invalid_request_error", "not_found");
    if (expected === "GET" ? !isGet : req.method !== expected) {
      return errorResponse(405, `${pathname} takes ${expected} requests. ${SUPPORTED}`, "invalid_request_error", "method_not_allowed", { allow: expected });
    }
    return expected === "GET" ? models() : chat(req);
  }

  return { handle, status };
}

function routeHeaders(r: TrafficRecord): Record<string, string> {
  return {
    ...(r.target ? { "x-tejrouter-target": headerText(r.target) } : {}),
    ...(r.kind ? { "x-tejrouter-kind": headerText(r.kind) } : {}),
    "x-tejrouter-reason": r.reason,
    "x-tejrouter-failed": String(r.failed.length),
  };
}

/** The reply when no target answered: which were tried, and why each did not. */
function nobodyAnswered(
  failed: FailedAttempt[],
  failures: Failed[],
  refuse: (status: number, message: string, type: string, code: string, headers: HeadersInit, logged: string) => Response,
): Response {
  const listing = (errors: { error: string }[]) => `No router or model answered. ${failed.map((f, i) => `${f.target}: ${errors[i].error.replace(/\.$/, "")}`).join("; ")}.`;
  const message = listing(failures);
  const logged = listing(failed);
  // Asking again cannot help when no target can take what this request asks for.
  if (failures.every((f) => f.skipped === "request")) return refuse(400, message, "invalid_request_error", "unsupported_parameters", {}, logged);
  const tried = failures.filter((f) => !f.skipped);
  if (tried.length && tried.every((f) => f.status === 429)) {
    const waitMs = Math.min(...tried.map((f) => f.restMs ?? RATE_LIMIT_REST_MS));
    return refuse(429, message, "rate_limit_error", "rate_limit_exceeded", { "retry-after": String(Math.ceil(waitMs / 1000)) }, logged);
  }
  return refuse(502, message, "upstream_error", "all_targets_failed", {}, logged);
}
