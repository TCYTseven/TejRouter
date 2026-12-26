import { callChatWith, MIN_RESPONSES_OUTPUT_TOKENS, type RouterTarget } from "@/lib/providers/openai";
import type { ChatMessage, ChatRequest, ChatResult, ProviderSpec } from "@/lib/types";
import { DONE, sseData } from "./sse";

/**
 * Lets targets that have no Chat Completions endpoint answer Chat Completions requests: routers that
 * speak the Responses API, and the practice routers. They take plain text only, so a request that
 * asks for more is refused here instead of losing part of what it asked for.
 */

export type ChatBody = Record<string, unknown>;

/* eslint-disable @typescript-eslint/no-explicit-any */

export function isTextOnly(spec: ProviderSpec): boolean {
  return Boolean(spec.simulated) || spec.api === "responses";
}

/** The text of a message's content, or null when it holds anything else (images, audio, files). */
function textContent(content: unknown): string | null {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content.map((p) => (p?.type === "text" && typeof p.text === "string" ? (p.text as string) : null));
  return parts.includes(null) ? null : parts.join("\n");
}

/** Every piece of text in a conversation: what was said, and what tools were called with. Images, audio and files are not text. */
export function messageTexts(messages: unknown[]): string[] {
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  return (messages as any[])
    .flatMap((m) => [m?.content, ...list(m?.content).map((p) => p?.text), ...list(m?.tool_calls).map((t) => t?.function?.arguments)])
    .filter((t): t is string => typeof t === "string");
}

/** Fields of a message that hold a word of the protocol or a file's bytes, unless there are other characters in them. */
const NOT_WRITTEN = new Set(["role", "type", "detail", "format", "data"]);
const DATA_URL = /^data:(?:[^\s,]*;base64,|[\w.+-]+\/[\w.+-]+[;,])/i;

/** Everything in the messages that someone may have written: texts, links, file names and what tools were called with. */
export function stringsIn(value: unknown, field = ""): string[] {
  if (typeof value === "number") return [String(value)];
  if (typeof value === "string") return (DATA_URL.test(value) && !/[^\S\r\n]/.test(value)) || (NOT_WRITTEN.has(field) && /^[\w+/=\r\n-]*$/.test(value)) ? [] : [value];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => [...(/\s/.test(key) ? [key] : []), ...stringsIn(v, key)]);
}

const ROLES: Record<string, ChatMessage["role"]> = { system: "system", developer: "system", user: "user", assistant: "assistant" };

/** Fields a reply carries that callers send back with the conversation; they ask for nothing. */
const ECHOED = new Set(["role", "content", "refusal", "annotations", "reasoning", "reasoning_content", "reasoning_details"]);

const isEmpty = (v: unknown) => v == null || (typeof v === "object" && Object.keys(v).length === 0);

/** The conversation as plain text messages, or what stands in the way of that. */
export function plainMessages(messages: unknown[]): { messages: ChatMessage[] } | { problem: string } {
  const plain: ChatMessage[] = [];
  for (const m of messages as any[]) {
    const role = typeof m?.role === "string" && Object.hasOwn(ROLES, m.role) ? ROLES[m.role] : null;
    if (!role) return { problem: `${m?.role ?? "unknown"} messages` };
    const extra = Object.keys(m).find((k) => !ECHOED.has(k) && !isEmpty(m[k]));
    if (extra) return { problem: `${extra} in messages` };
    const content = textContent(m.content);
    if (content == null) return { problem: "images or files in messages" };
    plain.push({ role, content });
  }
  return { messages: plain };
}

/** Labels for the router's own records. The reply is the same without them. */
const LABELS = ["user", "metadata", "safety_identifier", "prompt_cache_key"];

const HONOURED = new Set(["model", "messages", "stream", "stream_options", ...LABELS]);
const NUMBERS = new Set(["temperature", "max_tokens", "max_completion_tokens", "seed"]);

/** Values that spell out the default. Tool settings mean nothing without `tools`, which is refused itself. */
const DEFAULTS: Record<string, (v: any) => boolean> = {
  n: (v) => v === 1,
  top_p: (v) => v === 1,
  presence_penalty: (v) => v === 0,
  frequency_penalty: (v) => v === 0,
  logprobs: (v) => v === false,
  response_format: (v) => v?.type === "text",
  modalities: (v) => Array.isArray(v) && v.every((m) => m === "text"),
  tool_choice: () => true,
  parallel_tool_calls: () => true,
};

/** What a text-only target would have to leave out of this request ("tools, response_format"), or null when nothing. */
export function cannotHonour(body: ChatBody, spec: ProviderSpec): string | null {
  const problems = Object.keys(body).filter((key) => {
    const v = body[key];
    if (isEmpty(v) || HONOURED.has(key)) return false;
    if (NUMBERS.has(key)) return typeof v !== "number" || (key === "seed" && !spec.simulated); // The Responses API has no seed.
    return !(Object.hasOwn(DEFAULTS, key) && DEFAULTS[key](v));
  });
  const plain = plainMessages(body.messages as unknown[]);
  if ("problem" in plain) problems.push(plain.problem);
  return problems.length ? problems.join(", ") : null;
}

/** What a router says went wrong in a reply that did not fail as such. */
export class RouterError extends Error {
  /** `reported`: the error as the router sent it. */
  constructor(message: string, readonly reported: unknown) {
    super(message);
  }
}

/** A network failure in words: fetch itself only says "fetch failed" and keeps the reason in `cause`. */
export function networkError(e: unknown): string {
  const cause = e instanceof Error ? (e.cause as { message?: string; code?: string } | undefined) : undefined;
  return cause?.message || cause?.code || (e instanceof Error ? e.message : String(e));
}

function usageOf(r: ChatResult) {
  const { promptTokens, completionTokens, totalTokens, reasoningTokens } = r.usage;
  if (promptTokens == null && completionTokens == null && r.costSource !== "reported") return undefined;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(reasoningTokens != null ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
    ...(r.costSource === "reported" ? { cost: r.costUsd } : {}),
  };
}

/**
 * Calls a text-only target and answers as a Chat Completions endpoint would: a JSON body, or a
 * stream of chunks when the request asks for one. Rejects when the call fails without a status.
 */
export async function callAsChat(target: RouterTarget, model: string, body: ChatBody, signal: AbortSignal): Promise<Response> {
  const plain = plainMessages(body.messages as unknown[]);
  if ("problem" in plain) throw new Error(`cannot handle ${plain.problem}`);
  const limitKey = body.max_completion_tokens != null ? "max_completion_tokens" : "max_tokens";
  const maxTokens = body[limitKey] as number | null | undefined;
  const raised = target.spec.api === "responses" && maxTokens != null && maxTokens < MIN_RESPONSES_OUTPUT_TOKENS;
  const request: ChatRequest = {
    providerId: target.spec.id,
    model,
    messages: plain.messages,
    ...(body.temperature != null ? { temperature: body.temperature as number } : {}),
    ...(maxTokens != null ? { maxTokens } : {}),
    ...(body.seed != null ? { seed: body.seed as number } : {}),
  };

  // Watches the transport for what callChatWith does not report: headers such as Retry-After, the
  // router's own words when it refuses, and a second try without `temperature`.
  let calls = 0;
  let headers = new Headers();
  let refusal: string | null = null;
  let reported: { error: unknown } | null = null;
  const watched: typeof fetch = async (input, init) => {
    calls++;
    let res: Response;
    try {
      res = await (target.fetch ?? fetch)(input, init);
    } catch (e) {
      throw new Error(networkError(e));
    }
    headers = new Headers(res.headers);
    if (res.ok) return res;
    refusal = await res.text();
    return new Response(refusal, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "text/plain" } });
  };

  const id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`;
  const created = Math.floor(Date.now() / 1000);
  // No time limit here: the gateway limits the wait for each part itself.
  const call = (onDelta?: (text: string) => void) => callChatWith({ ...target, fetch: watched }, request, { signal, timeoutMs: null, onDelta, onRouterError: (error) => void (reported = { error }) });
  const errorOf = (r: ChatResult) => (reported ? new RouterError(r.error ?? "no answer", reported.error) : new Error(r.error ?? "no answer"));

  const respond = (payload: BodyInit, type: string) => {
    const out = new Headers({ "content-type": type });
    const requestId = headers.get("x-request-id");
    if (requestId) out.set("x-request-id", requestId);
    const ignored = [...LABELS.filter((k) => !isEmpty(body[k])), ...(calls > 1 ? ["temperature"] : []), ...(raised ? [limitKey] : [])];
    if (ignored.length) out.set("x-tejrouter-ignored", ignored.join(", "));
    return new Response(payload, { headers: out });
  };
  const failed = (r: ChatResult): Response => {
    if (r.httpStatus == null || r.httpStatus < 400 || refusal == null) throw errorOf(r);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(refusal, { status: r.httpStatus, headers });
  };

  if (body.stream !== true) {
    const r = await call();
    if (!r.ok) return failed(r);
    const choice = { index: 0, message: { role: "assistant", content: r.text, refusal: null }, finish_reason: r.finishReason ?? "stop", logprobs: null };
    return respond(JSON.stringify({ id, object: "chat.completion", created, model: r.servedModel ?? model, choices: [choice], usage: usageOf(r) }), "application/json");
  }

  return new Promise<Response>((resolve, reject) => {
    let out: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;
    const chunk = (choices: unknown[], more: object = {}) => {
      if (!closed) out?.enqueue(sseData({ id, object: "chat.completion.chunk", created, model, choices, ...more }));
    };
    // The status is only known once text arrives, so the response starts with the first piece of it.
    const open = () => {
      if (out) return;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (out = controller),
        cancel: () => void (closed = true),
      });
      resolve(respond(stream, "text/event-stream"));
      chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
    };
    call((text) => {
      open();
      chunk([{ index: 0, delta: { content: text }, finish_reason: null }]);
    })
      .then((r) => {
        if (!r.ok && !out) return resolve(failed(r));
        if (!r.ok) return closed ? undefined : out?.error(errorOf(r));
        open();
        // Which model answered is only known now.
        const served = { model: r.servedModel ?? model };
        const usage = usageOf(r);
        chunk([{ index: 0, delta: {}, finish_reason: r.finishReason ?? "stop" }], served);
        if (usage) chunk([], { ...served, usage });
        if (closed) return;
        out?.enqueue(sseData(DONE));
        out?.close();
      })
      .catch(reject);
  });
}

/** A whole reply as the stream the caller asked for, for routers that ignore `stream: true`. */
export function streamOf(completion: any): Response {
  const { choices, usage, ...rest } = completion;
  const head = { ...rest, object: "chat.completion.chunk" };
  const chunk = (c: unknown[], more: object = {}) => sseData({ ...head, choices: c, ...more });
  const parts: Uint8Array[] = [];
  for (const c of choices) {
    const index = c.index ?? 0;
    const delta = { role: "assistant", ...c.message };
    // Streamed tool calls carry their position, which whole ones do not.
    if (Array.isArray(delta.tool_calls)) delta.tool_calls = delta.tool_calls.map((t: object, i: number) => ({ index: i, ...t }));
    const logprobs = c.logprobs ? { logprobs: c.logprobs } : {};
    parts.push(chunk([{ index, delta, ...logprobs, finish_reason: null }]), chunk([{ index, delta: {}, finish_reason: c.finish_reason ?? "stop" }]));
  }
  if (usage) parts.push(chunk([], { usage }));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of [...parts, sseData(DONE)]) controller.enqueue(p);
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
