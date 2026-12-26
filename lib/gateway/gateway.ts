import { retryAfterMs } from "@/lib/bench/engine";
import { estimateCostUsd } from "@/lib/pricing";
import { asText, routedModel, type RouterTarget } from "@/lib/providers/openai";
import { classify } from "@/lib/routes/classify";
import { routeFor } from "@/lib/routes/routes-file";
import { formatTarget, parseTarget } from "@/lib/routes/targets";
import { promptText } from "@/lib/routes/text";
import type { RoutesFile } from "@/lib/routes/types";
import type { Usage } from "@/lib/types";
import { callAsChat, cannotHonour, isTextOnly, networkError, plainMessages, streamOf, type ChatBody } from "./adapt";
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

/** The error a router reported inside a 200 reply or a stream, or null. */
function errorIn(reply: any): { message: string; status: number | null } | null {
  const e = reply?.error ?? reply?.choices?.[0]?.error;
  if (!e) return null;
  const code = Number(e.code ?? e.status);
  const limited = /rate.?limit/i.test(`${e.code} ${e.type}`);
  return { message: clip(asText(e.message ?? e) ?? "unknown error"), status: code >= 400 && code <= 599 ? code : limited ? 429 : null };
}

/** What a failed HTTP reply says, without the markup of an error page. */
function httpError(status: number, text: string): string {
  let said = text.trim().startsWith("<") ? "" : text.trim();
  try {
    const body = JSON.parse(text);
    said = asText(body?.error?.message ?? body?.error ?? body?.message ?? body?.detail) ?? said;
  } catch {
    // Not JSON: the text itself is the message.
  }
  return `HTTP ${status}${said ? `: ${clip(said)}` : ""}`;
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

  constructor(private readonly keepText: boolean) {}

  read(reply: any): void {
    this.model = asText(reply.model) ?? this.model;
    const u = reply.usage;
    if (u && typeof u === "object") {
      const count = (v: unknown) => (typeof v === "number" ? v : null);
      this.usage = { promptTokens: count(u.prompt_tokens), completionTokens: count(u.completion_tokens), totalTokens: count(u.total_tokens) };
      this.cost = count(u.cost) ?? count(u.total_cost) ?? this.cost;
    }
    const choice = reply.choices?.[0];
    if (!choice || choice.index > 0) return;
    this.finish = asText(choice.finish_reason) ?? this.finish;
    const said = choice.delta ?? choice.message;
    if (!this.keepText || !said) return;
    if (typeof said.content === "string") this.text += said.content;
    if (said.tool_calls?.length || said.function_call || said.audio) this.mixed = true;
  }
}

/** Whether a chunk carries part of an answer. The first one often only names the role, before any work is done. */
function hasOutput(chunk: any): boolean {
  if (!Array.isArray(chunk?.choices)) return false;
  return chunk.choices.some((c: any) => {
    if (c?.finish_reason != null) return true;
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

type Outcome =
  /** `skipped` targets were never called: they are not set up, or cannot take this request. */
  | { type: "failed"; status: number | null; error: string; restMs?: number; skipped?: "setup" | "request" }
  /** The router says the request itself is wrong, so another target would not help. */
  | { type: "refused"; status: number; text: string; error: string; headers: Headers }
  | { type: "whole"; text: string; meter: Meter; headers: Headers }
  | { type: "stream"; held: SseEvent[]; events: EventReader; meter: Meter; headers: Headers };

export function createGateway(opts: GatewayOptions): Gateway {
  const { routes } = opts;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const kinds = [...new Set([...Object.keys(routes.routes), ...Object.keys(routes.classifier?.kinds ?? {})])];
  const health = new Map<string, { failures: number; restUntil: number }>();
  let requests = 0;
  let answered = 0;
  let spentUsd = 0;

  function status(): GatewayStatus {
    const at = now();
    const coolingDown = [...health].filter(([, h]) => h.restUntil > at).map(([target, h]) => ({ target, forMs: h.restUntil - at }));
    return { requests, answered, spentUsd, maxSpendUsd: opts.maxSpendUsd ?? null, coolingDown };
  }

  function noteFailure(name: string, failure: { status: number | null; restMs?: number }): void {
    const h = health.get(name) ?? { failures: 0, restUntil: 0 };
    if (failure.status === 429) {
      h.restUntil = now() + Math.min(failure.restMs ?? RATE_LIMIT_REST_MS, MAX_REST_MS);
    } else if (++h.failures >= FAILURES_BEFORE_REST) {
      h.restUntil = now() + FAILURE_REST_MS;
    }
    health.set(name, h);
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
  async function firstReply(res: Response, wantsStream: boolean, call: UpstreamCall): Promise<Outcome> {
    const headers = res.headers;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const error = httpError(res.status, text);
      if (res.status === 400 || res.status === 422) return { type: "refused", status: res.status, text, error, headers };
      return { type: "failed", status: res.status, error, restMs: retryAfterMs(Object.fromEntries(headers), now()) ?? undefined };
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
      const problem = errorIn(reply);
      if (problem) return { type: "failed", status: problem.status, error: problem.message };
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
      const problem = errorIn(event.json);
      if (problem) return { type: "failed", status: problem.status, error: problem.message };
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
      spentUsd += record.costUsd ?? 0;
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
    const hangUp = () => {
      finish({ ...bill(), ok: false, cancelled: true });
      call?.abort();
    };
    const refuse = (code: number, message: string, type: string, name: string, headers: HeadersInit = {}) => {
      finish({ status: code, error: message });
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
        return refuse(400, `The request body is not valid JSON: ${(e as Error).message}`, "invalid_request_error", "invalid_json");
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

      const failures: Extract<Outcome, { type: "failed" }>[] = [];
      for (const name of choice.targets) {
        const triedAt = now();
        call = new UpstreamCall();
        const { outcome, ...called } = await attempt(name, body, call);
        if (over) return unread();

        if (outcome.type === "failed") {
          call.abort();
          failures.push(outcome);
          record.failed.push({ target: name, status: outcome.status, error: outcome.error, latencyMs: now() - triedAt });
          if (!outcome.skipped) noteFailure(name, outcome);
          continue;
        }

        record.target = name;
        const headers = new Headers(routeHeaders(record));
        for (const h of ["x-request-id", "x-tejrouter-ignored"]) {
          const value = outcome.headers.get(h);
          if (value) headers.set(h, value);
        }
        if (outcome.type === "refused") {
          finish({ status: outcome.status, error: outcome.error });
          const isJson = outcome.headers.get("content-type")?.includes("json");
          headers.set("content-type", isJson ? "application/json" : "text/plain; charset=utf-8");
          return new Response(outcome.text, { status: outcome.status, headers });
        }

        const { meter } = outcome;
        bill = () => {
          const served = routedModel(meter.model, called.model, called.target!.spec, Object.fromEntries(outcome.headers));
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
          health.delete(name);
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
          broke: (error) => {
            finish({ ...bill(), ok: false, error });
            noteFailure(name, { status: null });
          },
          hangUp,
        });
        return new Response(stream, { headers });
      }
      return nobodyAnswered(record.failed, failures, refuse);
    } catch (e) {
      return refuse(500, `TejRouter failed: ${e instanceof Error ? e.message : String(e)}`, "internal_error", "internal_error");
    }
  }

  /** Calls one target and waits until it is known whether it answers. */
  async function attempt(name: string, body: ChatBody, call: UpstreamCall): Promise<{ outcome: Outcome; model: string; target: RouterTarget | null }> {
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

      const work = send(target, model, body, call).then((res) => firstReply(res, body.stream === true, call));
      const outcome = await call.within(work, timeoutMs);
      // Some proxies repeat the request in their errors; the key must not reach the log.
      if ("error" in outcome && apiKey) outcome.error = outcome.error.replaceAll(apiKey, "***");
      return { outcome, model, target };
    } catch (e) {
      return { outcome: { type: "failed", status: null, error: clip(e instanceof Error ? e.message : String(e)) }, model, target };
    }
  }

  /** Passes a stream on as the caller reads it, and ends it properly whatever the router does. */
  function relay(
    { held, events, meter }: Extract<Outcome, { type: "stream" }>,
    call: UpstreamCall,
    on: { wantsUsage: boolean; isOver: () => boolean; done: () => void; broke: (error: string) => void; hangUp: () => void },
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
        const fail = (message: string, last = sseData({ error: { message, type: "upstream_error", code: "stream_interrupted" } })) => {
          on.broke(message);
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
            if (meter.finish) return complete(sseData(DONE));
            return fail(`The router stopped in the middle of its reply: ${networkError(e)}`);
          }
          if (on.isOver()) return controller.error(call.signal.reason);
          if (!event) {
            // Some routers leave out the final [DONE]. Without a finish_reason either, the reply was cut off.
            return meter.finish ? complete(sseData(DONE)) : fail("The router stopped in the middle of its reply: the stream ended early");
          }
          if (event.data === DONE) return complete(event.raw);
          const problem = errorIn(event.json);
          if (problem) return fail(problem.message, (event.json as any).error ? event.raw : undefined);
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
  failures: { status: number | null; restMs?: number; skipped?: "setup" | "request" }[],
  refuse: (status: number, message: string, type: string, code: string, headers?: HeadersInit) => Response,
): Response {
  const message = `No target answered. ${failed.map((f) => `${f.target}: ${f.error.replace(/\.$/, "")}`).join("; ")}.`;
  // Asking again cannot help when no target can take what this request asks for.
  if (failures.every((f) => f.skipped === "request")) return refuse(400, message, "invalid_request_error", "unsupported_parameters");
  const tried = failures.filter((f) => !f.skipped);
  if (tried.length && tried.every((f) => f.status === 429)) {
    const waitMs = Math.min(...tried.map((f) => f.restMs ?? RATE_LIMIT_REST_MS));
    return refuse(429, message, "rate_limit_error", "rate_limit_exceeded", { "retry-after": String(Math.ceil(waitMs / 1000)) });
  }
  return refuse(502, message, "upstream_error", "all_targets_failed");
}
