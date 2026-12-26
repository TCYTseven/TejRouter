import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterTarget } from "@/lib/providers/openai";
import type { RoutesFile } from "@/lib/routes/types";
import { chunk, completion, event, routerAt, sendJson, sendStream, sleep, startUpstream, streamed, type Answer, type Upstream } from "@/test/upstream";
import { createGateway, type GatewayOptions } from "./gateway";
import type { TrafficRecord } from "./types";

const open: Upstream[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((u) => u.close()));
});

async function upstream(answer: Answer): Promise<Upstream> {
  const u = await startUpstream(answer);
  open.push(u);
  return u;
}

const ok = (content: string) => (res: Parameters<Answer>[0]) => sendJson(res, 200, completion(content));
const down = (res: Parameters<Answer>[0]) => sendJson(res, 503, { error: { message: "overloaded" } });

const A = "openrouter=openai/gpt-4o-mini";
const B = "requesty=anthropic/claude-sonnet-4.5";
const C = "martian=big";

function routesTo(to: string, ...fallbacks: string[]): RoutesFile {
  return { version: 1, createdAt: "2026-01-02T03:04:05.000Z", default: { to, fallbacks }, routes: {} };
}

/** A gateway over scripted routers, with the records it wrote. */
function gatewayOver(targets: Record<string, RouterTarget>, opts: Partial<GatewayOptions> = {}) {
  const records: TrafficRecord[] = [];
  const gateway = createGateway({
    routes: routesTo(A, B),
    resolve: (id) => targets[id] ?? null,
    timeoutMs: 2000,
    onRecord: (r) => records.push(r),
    ...opts,
  });
  const ask = (body: Record<string, unknown> | string, init: RequestInit = {}) =>
    gateway.handle(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
        ...init,
      }),
    );
  return { gateway, records, ask };
}

/** Reads a stream the way strict OpenAI clients do, and fails on anything they would trip over. */
async function readStrictly(res: Response, wantsUsage = false) {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const events = (await res.text()).split(/\r?\n\r?\n/);
  expect(events.pop()).toBe(""); // The last event is ended, too.
  const data = events.filter((e) => !e.startsWith(":")).map((e) => {
    expect(e).toMatch(/^data: /);
    return e.slice(6);
  });
  expect(data.pop()).toBe("[DONE]");
  let content = "";
  let finish: string | null = null;
  let usage: Record<string, unknown> | null = null;
  const tools: { id?: string; name: string; arguments: string }[] = [];
  for (const d of data) {
    const c = JSON.parse(d);
    if (c.error) throw new Error(c.error.message);
    expect(c.object).toBe("chat.completion.chunk");
    if (wantsUsage && c.usage) usage = c.usage;
    if (wantsUsage && !c.choices.length) continue;
    const [choice] = c.choices;
    expect(choice.delta).toBeTypeOf("object");
    content += choice.delta.content ?? "";
    for (const t of choice.delta.tool_calls ?? []) {
      tools[t.index] ??= { name: "", arguments: "" };
      if (t.id) tools[t.index].id = t.id;
      tools[t.index].name += t.function?.name ?? "";
      tools[t.index].arguments += t.function?.arguments ?? "";
    }
    finish = choice.finish_reason ?? finish;
  }
  return { content, finish, usage, tools };
}

const errorOf = async (res: Response) => (await res.json()).error as { message: string; type: string; code: string };

describe("passing a request on", () => {
  it("sends the caller's body verbatim, with only the model replaced and our own key", async () => {
    const up = await upstream(ok("4"));
    const { ask, records } = gatewayOver({ requesty: routerAt("requesty", up.url) }, { routes: routesTo(B) });
    const sent = {
      model: "tejrouter/auto",
      messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
      tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
      response_format: { type: "json_object" },
      made_up_field: { nested: [1, null, "é"] },
    };
    const res = await ask(sent, { headers: { "content-type": "application/json", authorization: "Bearer the-callers-own", cookie: "a=b" } });
    expect(await res.json()).toEqual(completion("4"));
    expect(up.seen[0].path).toBe("/v1/chat/completions");
    expect(up.seen[0].body).toEqual({ ...sent, model: "anthropic/claude-sonnet-4.5" });
    expect(up.seen[0].headers.authorization).toBe("Bearer key-of-requesty");
    expect(up.seen[0].headers.cookie).toBeUndefined();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ asked: "tejrouter/auto", target: B, ok: true, status: 200, stream: false, firstTokenMs: null, promptTokens: 1000, completionTokens: 500, failed: [] });
    expect(records[0]).not.toHaveProperty("messages");
  });

  it("asks OpenRouter for the cost and prefers it to an estimate", async () => {
    const up = await upstream((res) => sendJson(res, 200, completion("x", { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.25 } })));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    await ask({});
    expect(up.seen[0].body.usage).toEqual({ include: true });
    expect(records[0]).toMatchObject({ asked: "", costUsd: 0.25, costSource: "reported" });
    expect(gateway.status()).toMatchObject({ requests: 1, answered: 1, spentUsd: 0.25 });
  });

  it("estimates the cost from the model that answered when the body only repeats a routing alias", async () => {
    const up = await upstream((res) => sendJson(res, 200, completion("x", { model: "cyberouter/auto" }), { "x-served-model": "openai/gpt-4o-mini" }));
    const { ask, records } = gatewayOver({ enclave: routerAt("enclave", up.url, { defaultModel: "cyberouter/auto" }) }, { routes: routesTo("enclave") });
    await ask({});
    expect(up.seen[0].body.model).toBe("cyberouter/auto");
    expect(records[0]).toMatchObject({ target: "enclave", servedModel: "openai/gpt-4o-mini", costSource: "estimated" });
    expect(records[0].costUsd).toBeCloseTo((1000 * 0.15 + 500 * 0.6) / 1e6, 12);
  });

  it("returns 400 and 422 as they are, without trying another target", async () => {
    const said = '{ "error": {"message":"max_tokens is too large","param":"max_tokens"} }';
    const up = await upstream((res) => void res.writeHead(422, { "content-type": "application/json", "set-cookie": "s=1", "x-request-id": "r-9" }).end(said));
    const spare = await upstream(ok("never"));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    for (let i = 0; i < 4; i++) {
      const res = await ask({});
      expect(res.status).toBe(422);
      expect(await res.text()).toBe(said);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("x-request-id")).toBe("r-9");
    }
    expect(spare.seen).toHaveLength(0);
    expect(records[0]).toMatchObject({ target: A, ok: false, status: 422, error: "HTTP 422: max_tokens is too large", failed: [] });
    expect(gateway.status().coolingDown).toEqual([]);
  });

  it("does not forward the headers that describe the router's own connection", async () => {
    const { gzipSync } = await import("node:zlib");
    const up = await upstream((res) => {
      const packed = gzipSync(JSON.stringify(completion("zipped")));
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": String(packed.length), "x-api-key": "no" }).end(packed);
    });
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    const res = await ask({});
    expect([...res.headers.keys()].sort()).toEqual(["cache-control", "content-type", "x-tejrouter-failed", "x-tejrouter-reason", "x-tejrouter-target"]);
    expect((await res.json()).choices[0].message.content).toBe("zipped");
  });
});

describe("streaming", () => {
  it("passes text and tool calls through and hides the usage chunk nobody asked for", async () => {
    const parts = [
      ": OPENROUTER PROCESSING\n\n",
      event(chunk({ role: "assistant", content: null })),
      event(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "weather", arguments: "" } }] })),
      event(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":"Zü' } }] })),
      event(chunk({ tool_calls: [{ index: 0, function: { arguments: 'rich"}' } }] })),
      event(chunk({}, "tool_calls")),
      event({ ...chunk({}), choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }),
      event("[DONE]"),
    ];
    const up = await upstream((res) => sendStream(res, parts));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { record: true });
    const res = await ask({ stream: true, stream_options: { include_obfuscation: false } });
    const text = await res.clone().text();
    expect(text).toBe(parts.filter((p) => !p.includes("usage")).join(""));
    const reply = await readStrictly(res);
    expect(reply).toMatchObject({ content: "", finish: "tool_calls", tools: [{ id: "call_1", name: "weather", arguments: '{"city":"Zürich"}' }] });
    expect(up.seen[0].body.stream_options).toEqual({ include_obfuscation: false, include_usage: true });
    expect(records[0]).toMatchObject({ ok: true, stream: true, promptTokens: 10, completionTokens: 5, costUsd: 0.001, costSource: "reported" });
    expect(records[0].firstTokenMs).toBeTypeOf("number");
    expect(records[0].reply).toBeUndefined();
  });

  it("keeps the usage chunk for a caller who asked for it", async () => {
    const up = await upstream((res) => sendStream(res, streamed(["4", "2"])));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    const res = await ask({ stream: true, stream_options: { include_usage: true } });
    expect(await readStrictly(res, true)).toMatchObject({ content: "42", finish: "stop", usage: { prompt_tokens: 1000 } });
  });

  it("is untouched by where the network cuts it: inside characters, inside data lines, with CRLF", async () => {
    const whole = Buffer.from(streamed(["héllo ", "🙂", " 日本語"]).join("").replaceAll("\n", "\r\n"));
    const up = await upstream(async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.socket!.setNoDelay(true);
      for (let i = 0; i < whole.length; i += 7) {
        res.write(whole.subarray(i, i + 7));
        await new Promise((r) => setImmediate(r));
      }
      res.end();
    });
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { record: true });
    const res = await ask({ stream: true, stream_options: { include_usage: true } });
    const bytes = Buffer.from(await res.clone().arrayBuffer());
    expect(bytes.equals(whole)).toBe(true);
    expect((await readStrictly(res, true)).content).toBe("héllo 🙂 日本語");
    expect(records[0].reply).toBe("héllo 🙂 日本語");
  });

  it("adds the final [DONE] when a router leaves it out", async () => {
    const up = await upstream((res) => sendStream(res, streamed(["fine"]).slice(0, -1)));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    expect((await readStrictly(await ask({ stream: true }))).content).toBe("fine");
    expect(records[0]).toMatchObject({ ok: true, promptTokens: 1000 });
  });

  it("does not call a stream complete while one of its choices is still being written", async () => {
    const say = (index: number, content: string, finish_reason: string | null = null) => event({ ...chunk({}), choices: [{ index, delta: { content }, finish_reason }] });
    const cut = [say(0, "short"), say(1, "a much"), say(0, "", "stop"), say(1, " longer")];
    const up = await upstream((res, _body, call) => sendStream(res, call === 1 ? cut : [...cut, say(1, " one", "stop")]));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    expect(await (await ask({ stream: true, n: 2 })).text()).toMatch(/ended early[^\n]*\n\n$/);
    expect(records[0]).toMatchObject({ ok: false, target: A });
    expect(await (await ask({ stream: true, n: 2 })).text()).toMatch(/ one[^\n]*\n\ndata: \[DONE\]\n\n$/);
    expect(records[1]).toMatchObject({ ok: true });
  });

  it("turns a whole reply into a stream when a router ignores `stream`", async () => {
    const reply = completion("whole");
    reply.choices[0] = { index: 0, message: { role: "assistant", content: "whole", tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" } as never;
    const up = await upstream((res) => sendJson(res, 200, reply));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    expect(await readStrictly(await ask({ stream: true }))).toMatchObject({ content: "whole", finish: "tool_calls", tools: [{ id: "c", name: "f", arguments: "{}" }] });
    expect(records[0]).toMatchObject({ ok: true, stream: true, promptTokens: 1000 });
  });

  it("keeps the logprobs of a whole reply it turns into a stream", async () => {
    const logprobs = { content: [{ token: "hi", logprob: -0.1, bytes: null, top_logprobs: [] }] };
    const up = await upstream((res) => sendJson(res, 200, completion("hi", { choices: [{ index: 0, message: { role: "assistant", content: "hi" }, logprobs, finish_reason: "stop" }] })));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    const text = await (await ask({ stream: true, logprobs: true })).text();
    expect(JSON.parse(text.split("\n\n")[0].slice(6)).choices[0]).toEqual({ index: 0, delta: { role: "assistant", content: "hi" }, logprobs, finish_reason: null });
  });
});

describe("failing over", () => {
  const failing: [string, Answer, Partial<{ status: number | null; error: string }>][] = [
    ["a server error", down, { status: 503, error: "HTTP 503: overloaded" }],
    ["a bad key", (res) => sendJson(res, 401, { message: "No such key" }), { status: 401, error: "HTTP 401: No such key" }],
    ["an error page", (res) => void res.writeHead(502, { "content-type": "text/html" }).end("<html><h1>Bad gateway</h1></html>"), { status: 502, error: "HTTP 502" }],
    ["an error in a 200 reply", (res) => sendJson(res, 200, { error: { message: "Provider returned error", code: 429 } }), { status: 429, error: "Provider returned error" }],
    ["an error inside a choice", (res) => sendJson(res, 200, { choices: [{ error: { code: 502, message: "Upstream died" }, finish_reason: "error", message: { content: "" } }] }), { status: 502, error: "Upstream died" }],
    ["a 200 reply that is not JSON", (res) => void res.writeHead(200, { "content-type": "text/html" }).end("<html>sign in</html>"), { status: 200, error: "the reply is not JSON" }],
    ["a reply without choices", (res) => sendJson(res, 200, { ok: true }), { status: 200, error: "the reply has no choices" }],
    ["a cut connection", (res) => void res.socket!.destroy(), { status: null, error: "Network error: other side closed" }],
    ["headers that never come", () => {}, { status: null, error: "timed out after 300 ms" }],
    ["a body that never ends", (res) => void res.writeHead(200, { "content-type": "application/json" }).write('{"choices":'), { status: null, error: "timed out after 300 ms" }],
  ];

  it.each(failing)("goes to the next target on %s", async (_name, answer, expected) => {
    const first = await upstream(answer);
    const second = await upstream(ok("saved"));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) }, { timeoutMs: 300 });
    const res = await ask({});
    expect((await res.json()).choices[0].message.content).toBe("saved");
    expect(res.headers.get("x-tejrouter-target")).toBe(B);
    expect(res.headers.get("x-tejrouter-failed")).toBe("1");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ ok: true, target: B, failed: [{ target: A, ...expected }] });
  });

  const failingStreams: [string, Answer, string][] = [
    ["an error as the first event", (res) => sendStream(res, [event({ error: { message: "no capacity", code: 503 } }), event("[DONE]")]), "no capacity"],
    ["an error after comments and a chunk that only names the role", (res) => sendStream(res, [": hi\n\n", event(chunk({ role: "assistant", content: "" })), event({ error: { message: "died early" }, choices: [{ delta: {}, finish_reason: "error" }] })]), "died early"],
    ["an error after a first chunk with an empty finish_reason", (res) => sendStream(res, [event(chunk({ role: "assistant", content: "" }, "")), event({ error: { message: "died early" } })]), "died early"],
    ["a stream that ends before it says anything", (res) => sendStream(res, [": hi\n\n", event(chunk({ role: "assistant" }))]), "the stream ended without an answer"],
    ["an empty stream", (res) => sendStream(res, [event("[DONE]")]), "the stream ended without an answer"],
    ["comments and nothing else", (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => res.write(": still here\n\n"), 10);
      res.on("close", () => clearInterval(t));
    }, "timed out after 300 ms"],
  ];

  it.each(failingStreams)("leaves no trace in the stream of %s", async (_name, answer, error) => {
    const first = await upstream(answer);
    const second = await upstream((res) => sendStream(res, streamed(["saved"])));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) }, { timeoutMs: 300 });
    const res = await ask({ stream: true, stream_options: { include_usage: true } });
    expect(await res.clone().text()).toBe(streamed(["saved"]).join(""));
    expect((await readStrictly(res, true)).content).toBe("saved");
    expect(records[0].failed).toMatchObject([{ target: A, error }]);
  });

  it.each([
    ["the connection breaks", (res: Parameters<Answer>[0]) => void setTimeout(() => res.socket!.destroy(), 20), /stopped in the middle/],
    ["the stream just ends", (res: Parameters<Answer>[0]) => void res.end(), /ended early/],
    ["the last event is cut in half", (res: Parameters<Answer>[0]) => void res.end('data: {"choices":[{"delta":{"con'), /ended early/],
    ["nothing more comes", () => {}, /timed out after 300 ms/],
    ["an error sits inside a choice", (res: Parameters<Answer>[0]) => void res.write(event({ choices: [{ index: 0, delta: {}, error: { message: "Lost the model" }, finish_reason: "error" }] })), /Lost the model/],
    ["the router reports an error", (res: Parameters<Answer>[0]) => void res.write(event({ error: { message: "Provider disconnected" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] })), /Provider disconnected/],
  ])("ends the stream with an error event once text was sent and %s", async (_name, breaks, message) => {
    const up = await upstream((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event(chunk({ role: "assistant", content: "Once upon" })));
      breaks(res);
    });
    const spare = await upstream(ok("never"));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) }, { timeoutMs: 300 });
    const text = await (await ask({ stream: true })).text();
    const events = text.trimEnd().split("\n\n").map((e) => JSON.parse(e.slice(6)));
    expect(events).toHaveLength(2);
    expect(events[0].choices[0].delta.content).toBe("Once upon");
    expect(events[1].error.message).toMatch(message);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ ok: false, target: A, status: 200, stream: true });
    expect(records[0].error).toMatch(message);
    expect(records[0].cancelled).toBeUndefined();
    expect(spare.seen).toHaveLength(0);
  });

  it("counts the wait between chunks, not the length of the whole stream", async () => {
    const up = await upstream(async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const p of streamed(["a", "b", "c", "d"])) {
        res.write(p);
        await sleep(80);
      }
      res.end();
    });
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { timeoutMs: 300 });
    expect((await readStrictly(await ask({ stream: true }))).content).toBe("abcd");
    expect(records[0].latencyMs).toBeGreaterThan(400);
  });

  it("does not hold a slow reader's own pauses against the router", async () => {
    const up = await upstream((res) => sendStream(res, streamed(["a", "b", "c"])));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { timeoutMs: 150 });
    const reader = (await ask({ stream: true })).body!.getReader();
    let text = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      text += Buffer.from(r.value).toString();
      if (!text.includes("b")) await sleep(200);
    }
    expect(text).toContain("[DONE]");
    expect(records[0].ok).toBe(true);
  });

  it("says which targets failed and why when none answers", async () => {
    const first = await upstream(down);
    const gone = await startUpstream(() => {});
    await gone.close();
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", gone.url), martian: routerAt("martian", "", { apiKey: null }) }, { routes: routesTo(A, B, C) });
    const res = await ask({});
    expect(res.status).toBe(502);
    const e = await errorOf(res);
    expect(e.code).toBe("all_targets_failed");
    expect(e.message).toMatch(/^No router or model answered\. /);
    expect(e.message).toContain(`${A}: HTTP 503: overloaded; ${B}: Network error: connect ECONNREFUSED ${new URL(gone.url).host}; ${C}: not set up: add MARTIAN_API_KEY and MARTIAN_BASE_URL`);
    expect(records[0]).toMatchObject({ ok: false, status: 502, target: null });
    expect(records[0].failed.map((f) => f.status)).toEqual([503, null, null]);
  });

  it("answers 429 with the shortest wait when every target is rate limited", async () => {
    const first = await upstream((res) => sendJson(res, 429, {}, { "retry-after": "30" }));
    const second = await upstream((res) => sendJson(res, 429, {}, { "retry-after-ms": "1500" }));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) });
    const res = await ask({});
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("2");
    expect((await errorOf(res)).code).toBe("rate_limit_exceeded");
  });

  it("asks for no longer a wait than its own rests, and reads a reset time in milliseconds", async () => {
    let headers: () => Record<string, string> = () => ({ "retry-after": "86400" });
    const up = await upstream((res) => sendJson(res, 429, {}, headers()));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
    expect((await ask({})).headers.get("retry-after")).toBe("60");
    headers = () => ({ "x-ratelimit-reset": String(Date.now() + 30_000) });
    expect(["29", "30"]).toContain((await ask({})).headers.get("retry-after"));
  });

  it("never lets a router's key into an error", async () => {
    const up = await upstream((res) => sendJson(res, 403, { error: { message: "Bearer key-of-openrouter may not do this" } }));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
    expect(await (await ask({})).text()).not.toContain("key-of-openrouter");
    expect(records[0].failed[0].error).toBe("HTTP 403: Bearer *** may not do this");
  });

  const KEY = "sk-or-v1-SECRETSECRETSECRET";
  const leaks: [string, Answer, string?][] = [
    ["a 400 that repeats the request's headers", (res) => sendJson(res, 400, { error: { message: "bad header" }, headers: { authorization: `Bearer ${KEY}` } })],
    ["a message cut off inside the key", (res) => sendJson(res, 403, { error: { message: `${"x".repeat(285)}${KEY}` } })],
    ["an error without a message, cut off inside the key", (res) => sendJson(res, 200, { error: { pad: "x".repeat(160), sent: KEY } })],
    ["an error in the middle of a stream", (res) => sendStream(res, [event(chunk({ content: "a" })), event({ error: { message: `Bearer ${KEY} was revoked` } })])],
    ["a key that cannot be sent as a header", () => {}, `${KEY}\nSECRET=2`],
  ];
  it.each(leaks)("keeps the key out of the reply and the log on %s", async (_name, answer, apiKey = KEY) => {
    const up = await upstream(answer);
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url, { apiKey }) }, { routes: routesTo(A) });
    expect(await (await ask({ stream: true })).text()).not.toContain("SECRET");
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain("SECRET");
    expect(records[0].ok).toBe(false);
  });

  const written: [string, (key: string) => string][] = [
    ["as it is", (key) => key],
    ["with escaped slashes", (key) => key.replaceAll("/", "\\/")],
    ["with escaped symbols", (key) => key.replace(/[^\w]/g, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)],
  ];
  it.each(written)("hides a key with symbols in it, written %s", async (_name, write) => {
    const key = "sk/SECRET+SECRET==";
    const said = `{"error":{"message":"Bearer ${write(key)} is not valid"}}`;
    const events = [event(chunk({ content: "a" })), event(said)];
    const up = await upstream((res, body, call) => (call === 3 ? sendStream(res, events) : void res.writeHead(call === 1 ? 403 : 400, { "content-type": "application/json" }).end(said)));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url, { apiKey: key }) }, { routes: routesTo(A) });
    for (const stream of [false, false, true]) {
      const text = await (await ask({ stream })).text();
      expect(text).toContain("Bearer *** is not valid");
      expect(text).not.toContain("SECRET");
    }
    expect(JSON.stringify(records)).not.toContain("SECRET");
    expect(records[1].error).toBe("HTTP 400: Bearer *** is not valid");
  });

  it("leaves errors alone when the key is a placeholder", async () => {
    const tooLong = { error: { message: "This model's maximum context length is 8192 tokens.", code: "context_length_exceeded" } };
    const up = await upstream((res) => sendJson(res, 400, tooLong));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url, { apiKey: "x" }) }, { routes: routesTo(A) });
    expect(await (await ask({})).json()).toEqual(tooLong);
  });

  it("passes an error event on as it came when the key is not in it", async () => {
    const last = event({ error: { message: "Provider disconnected", code: 502, metadata: { provider: "x" } } });
    const up = await upstream((res) => sendStream(res, [event(chunk({ content: "a" })), last]));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    expect(await (await ask({ stream: true })).text()).toBe(event(chunk({ content: "a" })) + last);
  });
});

describe("a 400 or 422", () => {
  const retired = { message: "openai/gpt-4o-mini is not a valid model ID", code: 400 };
  const tooLong = { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9001 tokens.", type: "invalid_request_error", code: "context_length_exceeded" };

  const aboutTarget: [string, Answer][] = [
    ["a retired model", (res) => sendJson(res, 400, { error: retired })],
    ["an unknown model, by its code", (res) => sendJson(res, 400, { error: { message: "No can do", code: "model_not_found" } })],
    ["a model that is gone", (res) => sendJson(res, 400, { error: { message: "The model `mixtral-8x7b-32768` has been decommissioned and is no longer supported." } })],
    ["a prompt longer than the model takes", (res) => sendJson(res, 400, { error: tooLong })],
    ["a prompt that is too long, in other words", (res) => sendJson(res, 422, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } })],
    ["an error that wraps the provider's own", (res) => sendJson(res, 400, { error: { message: "Provider returned error", code: 400, metadata: { raw: JSON.stringify({ error: tooLong }) } } })],
    ["a model the router does not offer", (res) => sendJson(res, 400, { error: { message: "The requested model is not supported.", param: "model", code: "model_not_supported" } })],
    ["a model named only by the field", (res) => sendJson(res, 400, { error: { message: "Not one of ours", param: "model" } })],
    ["a model that does not exist, in few words", (res) => sendJson(res, 400, { error: { message: "Model Not Exist", type: "invalid_request_error", code: "invalid_request_error" } })],
    ["an unsupported model", (res) => sendJson(res, 422, { detail: "Unsupported model: openai/gpt-4o-mini" })],
    ["a model that was removed, in plain text", (res) => void res.writeHead(400, { "content-type": "text/plain" }).end("Model `x` has been removed")],
    ["a context limit, in Anthropic's words", (res) => sendJson(res, 400, { type: "error", error: { type: "invalid_request_error", message: "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again" } })],
    ["an error in a list", (res) => sendJson(res, 400, [{ error: { code: 400, message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", status: "INVALID_ARGUMENT" } }])],
    ["a prompt of too many tokens", (res) => sendJson(res, 422, { error: "Input validation error: `inputs` must have less than 4096 tokens. Given: 5000", error_type: "validation" })],
    ["a reply that no longer fits", (res) => sendJson(res, 422, { error: "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 4096. Given: 4000 `inputs` tokens and 512 `max_new_tokens`" })],
    ["a prompt longer than the model length", (res) => sendJson(res, 400, { object: "error", message: "The decoder prompt (length 5000) is longer than the maximum model length of 4096.", code: 400 })],
    ["too many tokens", (res) => sendJson(res, 400, { message: "too many tokens: total number of tokens in the prompt cannot exceed 4081" })],
    ["an invalid model identifier", (res) => sendJson(res, 400, { error: { message: "The provided model identifier is invalid.", code: "400" } })],
    ["a model that needs another plan", (res) => sendJson(res, 400, { error: { message: "Invocation of model ID acme.large-v1:0 with on-demand throughput isn\u2019t supported." } })],
    ["a model for another endpoint", (res) => sendJson(res, 400, { error: { message: "The chatCompletion operation does not work with the specified model, acme-codex.", code: "OperationNotSupported" } })],
    ["a model without a provider", (res) => sendJson(res, 400, { error: { message: "LLM Provider NOT provided. Pass in the LLM provider you are trying to call. You passed model=foo", code: "400" } })],
    ["a model's token limit", (res) => sendJson(res, 400, { error: { message: "Invalid request: Your request exceeded model token limit: 8192", type: "invalid_request_error" } })],
    ["a model that does not exist, in Chinese", (res) => sendJson(res, 400, { error: { code: "1211", message: "模型不存在，请检查模型代码。" } })],
    ["a model named only by where the error is", (res) => sendJson(res, 422, { detail: [{ type: "value_error", loc: ["body", "model"], msg: "Value error, 'foo' cannot be used" }] })],
    ["the same inside a 200 reply", (res) => sendJson(res, 200, { error: { ...tooLong, code: 400 } })],
    ["the same inside a 200 reply, with only its code in words", (res) => sendJson(res, 200, { error: tooLong })],
    ["the same as the first event of a stream", (res) => sendStream(res, [event({ error: { ...tooLong, code: 400 } })])],
  ];

  it.each(aboutTarget)("goes to the next target, and is not held against this one: %s", async (_name, answer) => {
    const first = await upstream(answer);
    const second = await upstream(ok("saved"));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) });
    for (let i = 0; i < 4; i++) {
      const res = await ask({ stream: i % 2 === 1 });
      expect(res.headers.get("x-tejrouter-target")).toBe(B);
      expect(await res.text()).toContain("saved");
    }
    expect(gateway.status().coolingDown).toEqual([]);
    expect(first.seen).toHaveLength(4);
    expect(records[0].failed).toMatchObject([{ target: A, status: expect.any(Number) }]);
    expect(records[0].failed[0].status! < 429).toBe(true);
  });

  it("comes back as the first one was when nobody answers", async () => {
    const said = JSON.stringify({ error: retired }, null, 1);
    const first = await upstream((res) => void res.writeHead(400, { "content-type": "application/json", "x-request-id": "r-1" }).end(said));
    const second = await upstream((res) => sendJson(res, 422, { error: tooLong }));
    const third = await upstream(down);
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url), martian: routerAt("martian", third.url) }, { routes: routesTo(C, A, B) });
    const res = await ask({});
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(said);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-request-id")).toBe("r-1");
    expect(res.headers.get("x-tejrouter-failed")).toBe("3");
    expect(records).toMatchObject([{ ok: false, status: 400, target: null, error: `HTTP 400: ${retired.message}`, failed: [{ target: C, status: 503 }, { target: A, status: 400 }, { target: B, status: 422 }] }]);
  });

  it.each([
    ["a reply", (res: Parameters<Answer>[0]) => sendJson(res, 200, { id: "x", error: { message: "`top_p` must be at most 1", code: 422 } })],
    ["a stream", (res: Parameters<Answer>[0]) => sendStream(res, [": hi\n\n", event({ error: { message: "`top_p` must be at most 1", code: 422 } })])],
    ["a choice", (res: Parameters<Answer>[0]) => sendJson(res, 200, { choices: [{ error: { message: "`top_p` must be at most 1", code: 422 } }] })],
  ])("is the caller's too when %s with status 200 holds it", async (_name, answer) => {
    const up = await upstream(answer);
    const spare = await upstream(ok("never"));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    for (let i = 0; i < 4; i++) {
      const res = await ask({ stream: true });
      expect(res.status).toBe(422);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.json()).toEqual({ error: { message: "`top_p` must be at most 1", code: 422 } });
    }
    expect(spare.seen).toHaveLength(0);
    expect(gateway.status().coolingDown).toEqual([]);
    expect(records[0]).toMatchObject({ target: A, ok: false, status: 422, error: "`top_p` must be at most 1", failed: [] });
  });

  const aboutModels = "Our ML model from 2019 was retired. How large is its context window?";
  it.each([
    ["a refusal with the prompt next to it", { error: { message: "Content policy violation", code: "content_policy_violation", input: aboutModels } }],
    ["a validation error that lists the input", { detail: [{ type: "less_than_equal", loc: ["body", "top_p"], msg: "Input should be at most 1", input: { messages: [aboutModels] } }] }],
    ["a refusal with the prompt in its message", { error: { message: `Your request was blocked by the content policy: "${aboutModels}"`, type: "invalid_request_error", code: "content_policy_violation" } }],
    ["a limit on the length of the reply", { error: { message: "`max_tokens` must be less than or equal to `8192`, the maximum value for `max_tokens` is less than the `context_window` for this model", type: "invalid_request_error" } }],
    ["a limit on the length of the reply, by its new name", { error: { message: "`max_completion_tokens` must be less than or equal to `8192`, the maximum value for `max_completion_tokens` is less than the `context_window` for this model", type: "invalid_request_error" } }],
    ["a parameter the model does not take", { message: 'The model returned the following errors: "thinking.type.enabled" is not supported here. Use "thinking.type.adaptive".' }],
    ["a refusal in a single sentence", { error: `Violated guardrail policy: ${aboutModels}` }],
    ["a message that lists the input", { object: "error", message: `[{'type': 'less_than_equal', 'loc': ('body', 'top_p'), 'msg': 'Input should be at most 1', 'input': {'messages': [{'role': 'user', 'content': '${aboutModels}'}]}}]`, code: 400 }],
    ["a provider's error that repeats the input", { error: { message: "Provider returned error", code: 400, metadata: { raw: JSON.stringify({ error: { message: "Flagged", input: aboutModels } }) } } }],
  ])("is not taken for one about the model because the prompt speaks of models: %s", async (_name, said) => {
    const up = await upstream((res) => sendJson(res, 400, said));
    const spare = await upstream(ok("never"));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    const res = await ask({ messages: [{ role: "user", content: aboutModels }] });
    expect([res.status, await res.json()]).toEqual([400, said]);
    expect(spare.seen).toHaveLength(0);
  });

  const suspended = "The user says his account has been suspended and his usage limits are gone.";
  it.each([
    ["value:", { error: { message: `Extra inputs are not permitted, field: 'messages[1].reasoning_content', value: '${suspended}'`, type: "invalid_request_error" } }],
    ["input_value=", { error: `1 validation error for ValidatorIterator\n0.type\n  Field required [type=missing, input_value={'text': '${suspended}'}, input_type=dict]` }],
  ])("is not taken for one about the account because the prompt speaks of one, after %s", async (_name, said) => {
    const up = await upstream((res) => sendJson(res, 400, said));
    const spare = await upstream(ok("never"));
    const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    for (let i = 0; i < 3; i++) expect((await ask({ messages: [{ role: "user", content: suspended }] })).status).toBe(400);
    expect(gateway.status().coolingDown).toEqual([]);
  });

  const flagged = { message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy.", type: "invalid_request_error", param: null, code: "invalid_prompt" };
  const refusals: [string, Answer, string?][] = [
    ["in a 200 reply", (res) => sendJson(res, 200, { error: flagged })],
    ["as the first event of a stream", (res) => sendStream(res, [event({ error: flagged })])],
    ["by a content filter", (res) => sendStream(res, [event({ error: { message: "The response was filtered.", code: "content_filter", param: "prompt" } })])],
    ["for a wrong parameter, with only its type in words", (res) => sendJson(res, 200, { error: { message: "`top_p` must be at most 1", type: "invalid_request_error" } })],
    ["on a Responses API router", (res) => sendStream(res, [event({ type: "response.failed", response: { status: "failed", error: { code: "invalid_prompt", message: flagged.message } } })]), "ramp"],
    [
      "on a Responses API router, right behind the first word",
      (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(event({ type: "response.output_text.delta", delta: "Sure" }) + event({ type: "response.failed", response: { status: "failed", error: { code: "invalid_prompt", message: flagged.message } } }));
      },
      "ramp",
    ],
  ];
  it.each(refusals)("is what a refusal %s counts as, without a number in it", async (_name, answer, id = "openrouter") => {
    const up = await upstream(answer);
    const spare = await upstream(ok("never"));
    const { ask, gateway } = gatewayOver({ [id]: routerAt(id, up.url), requesty: routerAt("requesty", spare.url) }, { routes: routesTo(`${id}=small`, B) });
    for (let i = 0; i < 4; i++) expect((await ask({ stream: true })).status).toBe(400);
    expect(spare.seen).toHaveLength(0);
    expect(gateway.status().coolingDown).toEqual([]);
  });

  it("is not what a failure of the network or the server counts as, whatever words are in it", async () => {
    const spare = await upstream(ok("saved"));
    const offline = async () => Promise.reject(new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND guardrails.example") }));
    const busy = await upstream((res) => sendJson(res, 200, { error: { type: "server_error", code: "server_error", message: "The content filter service timed out, please retry" } }));
    const failing = await upstream((res) => sendStream(res, [event({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "The content filter service timed out, please retry" } } })]));
    for (const first of [routerAt("ramp", failing.url), routerAt("ramp", "http://guardrails.example", { fetch: offline as typeof fetch }), routerAt("openrouter", "http://guardrails.example", { fetch: offline as typeof fetch }), routerAt("openrouter", busy.url)]) {
      const id = first.spec.id;
      const { ask, records, gateway } = gatewayOver({ [id]: first, requesty: routerAt("requesty", spare.url) }, { routes: routesTo(`${id}=small`, B) });
      for (let i = 0; i < 3; i++) expect((await ask({})).headers.get("x-tejrouter-target")).toBe(B);
      expect(records[0].failed[0].status).toBe(null);
      expect(gateway.status().coolingDown).toHaveLength(1);
    }
  });

  const accounts: [string, object][] = [
    ["a key that is not valid", [{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }]],
    ["an incorrect key", { code: "Client specified an invalid argument", error: "Incorrect API key provided: xa***ab." }],
    ["a spent budget", { error: { message: "Budget has been exceeded! Current cost: 10.2, Max budget: 10.0", type: "budget_exceeded", code: "400" } }],
    ["an expired key", [{ error: { code: 400, message: "API key expired. Please renew the API key.", status: "INVALID_ARGUMENT" } }]],
    ["a usage limit", { type: "error", error: { type: "invalid_request_error", message: "You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC." } }],
    ["a billing limit", { error: { message: "Billing hard limit has been reached", type: "invalid_request_error", code: "billing_hard_limit_reached" } }],
    ["a disabled account", { type: "error", error: { type: "invalid_request_error", message: "This organization has been disabled." } }],
    ["an empty account", { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the API. Please go to Plans & Billing." } }],
  ];
  it.each(accounts)("is a failure of the target when it is about %s", async (_name, said) => {
    const up = await upstream((res) => sendJson(res, 400, said));
    const spare = await upstream(ok("saved"));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    for (let i = 0; i < 3; i++) expect((await ask({})).headers.get("x-tejrouter-target")).toBe(B);
    expect(records[0].failed).toMatchObject([{ target: A, status: 400 }]);
    expect(gateway.status().coolingDown).toMatchObject([{ target: A }]);
    // Whoever calls cannot do anything about the account, so it is not their 400.
    expect((await ask({ model: A })).status).toBe(502);
  });

  it("closes the call when it is the first event of a stream that stays open", async () => {
    const up = await upstream((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event({ error: { message: "bad top_p", code: 422 } }));
    });
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    for (let i = 0; i < 5; i++) expect((await ask({ stream: true })).status).toBe(422);
    await vi.waitFor(() => expect(up.cut).toBe(5));
  });

  it("comes straight back from a target the caller named", async () => {
    const up = await upstream((res, body) => (body.stream ? sendStream(res, [event({ error: retired })]) : sendJson(res, 400, { error: retired })));
    const spare = await upstream(ok("never"));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    for (const stream of [false, true]) {
      const res = await ask({ model: A, stream });
      expect([res.status, await res.json()]).toEqual([400, { error: retired }]);
    }
    expect(spare.seen).toHaveLength(0);
    expect(records).toMatchObject([{ target: A, status: 400, failed: [] }, { target: A, status: 400, failed: [] }]);
  });

  it("is not held against a target when it ends a stream", async () => {
    const up = await upstream((res) => sendStream(res, [event(chunk({ content: "a" })), event({ error: { message: "Flagged", code: 400 } })]));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    for (let i = 0; i < 4; i++) await (await ask({ stream: true })).text();
    expect(records[3]).toMatchObject({ ok: false, error: "Flagged" });
    expect(gateway.status().coolingDown).toEqual([]);
  });

  it("rests a Responses API router that says it is over its rate limit", async () => {
    const up = await upstream((res) => sendStream(res, [event({ type: "response.failed", response: { status: "failed", error: { code: "rate_limit_exceeded", message: "Rate limit reached on tokens per min (TPM)." } } })]));
    const spare = await upstream(ok("saved"));
    const { ask, records, gateway } = gatewayOver({ ramp: routerAt("ramp", up.url), openrouter: routerAt("openrouter", spare.url) }, { routes: routesTo("ramp=small", A) });
    expect((await ask({})).status).toBe(200);
    expect(records[0].failed[0].status).toBe(429);
    expect(gateway.status().coolingDown).toMatchObject([{ target: "ramp=small" }]);
  });

  it("is told apart on a Responses API router as well", async () => {
    const up = await upstream((res) => sendStream(res, [event({ type: "response.failed", response: { status: "failed", error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } } })]));
    const spare = await upstream(ok("saved"));
    const { ask, records, gateway } = gatewayOver({ ramp: routerAt("ramp", up.url), openrouter: routerAt("openrouter", spare.url) }, { routes: routesTo("ramp=small", A) });
    for (let i = 0; i < 4; i++) expect((await ask({})).status).toBe(200);
    expect(records[0].failed).toMatchObject([{ status: 400, error: "Stream error: Your input exceeds the context window of this model." }]);
    expect(gateway.status().coolingDown).toEqual([]);
    const pinned = await ask({ model: "ramp=small" });
    expect([pinned.status, (await errorOf(pinned)).message]).toEqual([400, "Stream error: Your input exceeds the context window of this model."]);
  });
});

describe("resting failed targets", () => {
  it("tries a rate-limited target last until its Retry-After has passed", async () => {
    let at = 1_000_000;
    const first = await upstream((res, _body, call) => (call === 1 ? sendJson(res, 429, {}, { "retry-after": "20" }) : ok("first")(res)));
    const second = await upstream((res, _body, call) => (call === 2 ? down(res) : ok("second")(res)));
    const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) }, { now: () => at });
    const said = async (body = {}) => (await (await ask(body)).json()).choices[0].message.content;

    expect(await said()).toBe("second");
    expect(gateway.status().coolingDown).toEqual([{ target: A, forMs: 20_000 }]);
    // Resting means last, not never.
    expect(await said()).toBe("first");
    expect(gateway.status().coolingDown).toEqual([]);

    first.seen.length = 0; // The next call is its first again: a 429.
    expect(await said()).toBe("second");
    expect(await said()).toBe("second");
    expect(first.seen).toHaveLength(1);
    // A caller who names the target gets it, resting or not.
    expect(await said({ model: A })).toBe("first");
    first.seen.length = 0;
    await said();
    at += 20_001;
    expect(await said()).toBe("first");
  });

  it("rests a target after three failures in a row, for a minute at most when rate limited", async () => {
    let at = 0;
    const answers: Answer[] = [down, down, ok("up"), down, down, down];
    const first = await upstream((res, body, call) => (answers[call - 1] ?? down)(res, body, call));
    const second = await upstream((res, _b, call) => (call === 20 ? sendJson(res, 429, {}, { "retry-after": "3600" }) : ok("spare")(res)));
    const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) }, { now: () => at });
    for (let i = 0; i < 5; i++) await ask({});
    expect(gateway.status().coolingDown).toEqual([]);
    await ask({});
    expect(gateway.status().coolingDown).toEqual([{ target: A, forMs: 30_000 }]);
    await ask({});
    expect(first.seen).toHaveLength(6);
    // Still down after its rest: one more failure sends it back.
    at += 30_001;
    await ask({});
    expect(first.seen).toHaveLength(7);
    expect(gateway.status().coolingDown).toEqual([{ target: A, forMs: 30_000 }]);

    second.seen.length = 19;
    second.seen.fill(second.seen[0]);
    await ask({ model: B });
    expect(gateway.status().coolingDown).toContainEqual({ target: B, forMs: 60_000 });
  });

  it("counts streams that break off, although each of them started well", async () => {
    const up = await upstream((res) => sendStream(res, [event(chunk({ content: "Once" }))]));
    const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    for (let i = 0; i < 3; i++) await (await ask({ stream: true })).text();
    expect(gateway.status().coolingDown.map((c) => c.target)).toEqual([A]);
  });

  it("keeps the rest a target asked for when an older stream from it ends well", async () => {
    let at = 0;
    let end = () => {};
    const up = await upstream(async (res, _body, call) => {
      if (call !== 1) return call === 2 ? sendJson(res, 429, {}, { "retry-after": "60" }) : ok("back")(res);
      res.writeHead(200, { "content-type": "text/event-stream" }).write(event(chunk({ content: "slow" })));
      await new Promise<void>((resolve) => (end = resolve));
      res.end(event(chunk({}, "stop")) + event("[DONE]"));
    });
    const spare = await upstream(ok("spare"));
    const { ask, gateway, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) }, { now: () => at });
    const older = await ask({ stream: true });
    at += 1000;
    await ask({});
    end();
    await older.text();
    expect(records[1]).toMatchObject({ ok: true, target: A, stream: true });
    expect(gateway.status().coolingDown).toEqual([{ target: A, forMs: 60_000 }]);
    // A call made since then is news: the target answers again.
    at += 1000;
    expect((await ask({ model: A })).status).toBe(200);
    expect(gateway.status().coolingDown).toEqual([]);
  });

  it("does not shorten a rest when the target fails again during it", async () => {
    const up = await upstream((res, _body, call) => (call === 1 ? sendJson(res, 429, {}, { "retry-after": "60" }) : call === 2 ? sendJson(res, 429, {}) : down(res)));
    const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { now: () => 0 });
    for (let i = 0; i < 5; i++) {
      await ask({ model: A });
      expect(gateway.status().coolingDown).toEqual([{ target: A, forMs: 60_000 }]);
    }
  });
});

describe("choosing the target", () => {
  const routes: RoutesFile = {
    ...routesTo(A),
    routes: { billing: { to: B, fallbacks: [] }, "請求 100%": { to: C, fallbacks: [] } },
    classifier: {
      minScore: 0.1,
      minLead: 0.05,
      weights: { refund: 1, invoice: 1, poem: 1, コー: 1, ード: 1 },
      kinds: { billing: { refund: 0.7, invoice: 0.7 }, "請求 100%": { コー: 0.7, ード: 0.7 }, poetry: { poem: 1 } },
    },
  };

  async function everywhere() {
    const up = await upstream(ok("x"));
    const targets = Object.fromEntries(["openrouter", "requesty", "martian"].map((id) => [id, routerAt(id, up.url)]));
    return { up, ...gatewayOver(targets, { routes }) };
  }

  it.each([
    ["auto", "Where is my refund?", "billing", "recognised", B],
    ["tejrouter", "コード", "請求 100%", "recognised", C],
    [undefined, "Write a poem", "poetry", "default", A],
    ["tejrouter/auto", "zzz", null, "default", A],
    ["tejrouter/billing", "Write a poem", "billing", "named", B],
    ["tejrouter/poetry", "Where is my refund?", "poetry", "default", A],
    ["requesty=x/y:free", "Where is my refund?", null, "pinned", "requesty=x/y:free"],
    ["openrouter", "Where is my refund?", null, "pinned", "openrouter"],
  ])("model %s on %j", async (model, content, kind, reason, target) => {
    const { up, ask, records } = await everywhere();
    const res = await ask({ ...(model ? { model } : {}), messages: [{ role: "user", content }] });
    expect(res.status).toBe(200);
    expect(records[0]).toMatchObject({ asked: model ?? "", kind, reason, target });
    expect(up.seen[0].body.model).toBe(target.split("=")[1] ?? "its-default");
    expect(res.headers.get("x-tejrouter-reason")).toBe(reason);
    const header = res.headers.get("x-tejrouter-kind");
    expect(header && decodeURIComponent(header)).toBe(kind);
  });

  it.each([
    ["gpt-4o", /openrouter=gpt-4o"/],
    ["openai/gpt-4o", /openrouter=openai\/gpt-4o"/],
    ["nope=gpt-4o", /tejrouter\/auto/],
    ["openrouter=", /tejrouter\/auto/],
    ["tejrouter/toString", /Kinds: billing, 請求 100%, poetry/],
  ])("refuses the unknown model %s instead of answering with another", async (model, says) => {
    const { up, ask, records } = await everywhere();
    const res = await ask({ model });
    expect(res.status).toBe(404);
    const e = await errorOf(res);
    expect(e).toMatchObject({ code: "model_not_found", type: "invalid_request_error" });
    expect(e.message).toMatch(says);
    expect(up.seen).toHaveLength(0);
    expect(records).toMatchObject([{ asked: model, ok: false, status: 404, target: null }]);
  });

  it("does not fall back when the caller named the target", async () => {
    const first = await upstream(down);
    const second = await upstream(ok("never"));
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) });
    expect((await ask({ model: A })).status).toBe(502);
    expect(second.seen).toHaveLength(0);
  });

  it("lists the names a caller can use", async () => {
    const { gateway } = await everywhere();
    const list = await (await gateway.handle(new Request("http://x/v1/models"))).json();
    expect(list.data.map((m: { id: string }) => m.id)).toEqual(["tejrouter/auto", "tejrouter/billing", "tejrouter/請求 100%", "tejrouter/poetry", A, B, C]);
    expect(list.data[0]).toEqual({ id: "tejrouter/auto", object: "model", created: 1767323045, owned_by: "tejrouter" });
  });
});

describe("targets that only take plain text", () => {
  it("skips them for a request they cannot honour, and says so", async () => {
    const up = await upstream(ok("with tools"));
    const { ask, records } = gatewayOver({ ramp: routerAt("ramp", "http://127.0.0.1:1"), openrouter: routerAt("openrouter", up.url) }, { routes: routesTo("ramp=gpt-5.6-sol", A) });
    const res = await ask({ tools: [{ type: "function", function: { name: "f" } }], top_p: 0.5 });
    expect(res.status).toBe(200);
    expect(records[0].failed).toEqual([{ target: "ramp=gpt-5.6-sol", status: null, error: "cannot handle tools, top_p", latencyMs: expect.any(Number) }]);

    // Asking again would not help, so this is the caller's 400 and not a 502 that clients retry.
    const pinned = await ask({ model: "ramp=gpt-5.6-sol", tools: [{ type: "function", function: { name: "f" } }] });
    expect(pinned.status).toBe(400);
    expect((await errorOf(pinned)).message).toContain("cannot handle tools");
  });

  it("reads a Responses API router like any other: its stream, its cost and its rate limit", async () => {
    const limited: Answer = (res) => sendJson(res, 429, { error: { message: "slow down" } }, { "retry-after": "7" });
    const said = [
      { type: "response.output_text.delta", delta: "Zü" },
      { type: "response.output_text.delta", delta: "rich" },
      { type: "response.completed", response: { status: "completed", model: "gpt-5.6-sol", usage: { input_tokens: 12, output_tokens: 3, cost: 0.002 } } },
    ];
    const up = await upstream((res, body, call) => (call === 1 ? sendStream(res, said.map(event)) : limited(res, body, call)));
    const spare = await upstream(ok("spare"));
    const { ask, records, gateway } = gatewayOver({ ramp: routerAt("ramp", up.url), openrouter: routerAt("openrouter", spare.url) }, { routes: routesTo("ramp=gpt-5.6-sol", A) });
    expect(await readStrictly(await ask({ stream: true }))).toMatchObject({ content: "Zürich", finish: "stop" });
    expect(records[0]).toMatchObject({ ok: true, target: "ramp=gpt-5.6-sol", promptTokens: 12, costUsd: 0.002, costSource: "reported" });
    await ask({});
    expect(records[1]).toMatchObject({ ok: true, target: A, failed: [{ status: 429, error: "HTTP 429: slow down" }] });
    expect(gateway.status().coolingDown[0].forMs).toBeGreaterThan(5000);
  });

  it("answers from a practice router, streamed and whole, with its cost", async () => {
    const sim = routerAt("sim-oracle", "sim://oracle", { apiKey: null, defaultModel: "sim/auto" });
    const { ask, records, gateway } = gatewayOver({ "sim-oracle": sim }, { routes: routesTo("sim-oracle"), record: true });
    const whole = await (await ask({})).json();
    expect(whole.choices[0]).toMatchObject({ message: { role: "assistant", content: expect.stringContaining("practice") }, finish_reason: "stop" });
    const streamed = await readStrictly(await ask({ stream: true }));
    expect(streamed).toMatchObject({ content: whole.choices[0].message.content, finish: "stop" });
    for (const r of records) {
      expect(r).toMatchObject({ ok: true, servedModel: "sim/small", costSource: "estimated", messages: [{ role: "user", content: "hi" }], reply: whole.choices[0].message.content });
      expect(r.costUsd).toBeGreaterThan(0);
    }
    expect(gateway.status().spentUsd).toBeCloseTo(records[0].costUsd! * 2, 12);
  });
});

describe("callers", () => {
  it("cuts the upstream call when the caller hangs up while waiting, and blames nobody", async () => {
    const up = await upstream(() => {});
    const spare = await upstream(ok("never"));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url), requesty: routerAt("requesty", spare.url) });
    for (let i = 0; i < 4; i++) {
      const caller = new AbortController();
      const reply = ask({}, { signal: caller.signal });
      await vi.waitFor(() => expect(up.seen).toHaveLength(i + 1));
      caller.abort();
      expect((await reply).status).toBe(499);
    }
    await vi.waitFor(() => expect(up.cut).toBe(4));
    expect(spare.seen).toHaveLength(0);
    expect(records).toHaveLength(4);
    expect(records[0]).toMatchObject({ cancelled: true, ok: false, status: 499, target: null, failed: [] });
    expect(gateway.status().coolingDown).toEqual([]);
  });

  it("does not call anyone for a caller who has already left", async () => {
    const up = await upstream(ok("never"));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    expect((await ask({ model: "auto" }, { signal: AbortSignal.abort() })).status).toBe(499);
    expect(up.seen).toHaveLength(0);
    expect(records).toMatchObject([{ cancelled: true, status: 499, asked: "" }]);
  });

  it.each(["cancels the body", "aborts the request"])("cuts the upstream call when the caller %s mid-stream", async (how) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const up = await upstream((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => res.write(event(chunk({ content: "more " }))), 5);
      res.on("close", () => clearInterval(t));
    });
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    const caller = new AbortController();
    const reader = (await ask({ stream: true }, { signal: caller.signal })).body!.getReader();
    await reader.read();
    if (how === "aborts the request") {
      caller.abort();
      await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow("hung up");
    } else {
      await reader.cancel();
    }
    await vi.waitFor(() => expect(up.cut).toBe(1));
    await sleep(20);
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ cancelled: true, ok: false, target: A, status: 200 });
  });

  it("gives up on a transport that ignores being called off", async () => {
    const stuck: typeof fetch = () => new Promise(() => {});
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", "http://x") }, { fetch: stuck, timeoutMs: 30, routes: routesTo(A) });
    expect((await ask({})).status).toBe(502);
    expect(records[0].failed[0].error).toBe("timed out after 30 ms");
  });

  it("refuses new requests once the spend limit is reached", async () => {
    const up = await upstream((res) => sendJson(res, 200, completion("x", { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.4 } })));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { maxSpendUsd: 1 });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await ask({ model: i === 4 ? A : "auto" })).status);
    expect(statuses).toEqual([200, 200, 200, 402, 402]);
    expect(up.seen).toHaveLength(3);
    expect(records.map((r) => r.status)).toEqual(statuses);
  });

  it("does not count a cost it cannot know", async () => {
    const up = await upstream((res) => sendJson(res, 200, completion("x", { model: "someone/new-model" })));
    const { ask, records, gateway } = gatewayOver({ martian: routerAt("martian", up.url) }, { routes: routesTo(C), maxSpendUsd: 0.000001 });
    await ask({});
    expect((await ask({})).status).toBe(200);
    expect(records[0]).toMatchObject({ costUsd: null, costSource: null, promptTokens: 1000 });
    expect(gateway.status().spentUsd).toBe(0);
  });

  describe("counting replies that end without a cost towards the spend limit", () => {
    // 4,000 characters in (3,000 of text and 1,000 of a tool call), and 400 out, at list price.
    const messages = [
      { role: "user", content: [{ type: "text", text: "x".repeat(3000) }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(100_000)}` } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "y".repeat(1000) } }] },
    ];
    const guess = (1000 * 0.15 + 100 * 0.6) / 1e6;
    const said = [event(chunk({ role: "assistant", content: "z".repeat(200) })), event(chunk({ tool_calls: [{ index: 0, function: { arguments: "z".repeat(200) } }] }))];

    const ends: [string, string[], (res: Parameters<Answer>[0]) => unknown, number][] = [
      ["the caller stops", said, () => {}, 2],
      ["the caller leaves once the text is complete", [...said, event(chunk({}, "stop"))], () => {}, 3],
      ["the router breaks it off", said, (res) => res.end(), Infinity],
      ["the router never reports its tokens", [...said, event(chunk({}, "stop")), event("[DONE]")], (res) => res.end(), Infinity],
    ];
    it.each(ends)("when %s", async (_name, parts, then, reads) => {
      const up = await upstream((res) => {
        res.writeHead(200, { "content-type": "text/event-stream" }).write(parts.join(""));
        return then(res);
      });
      const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { maxSpendUsd: guess });
      const reader = (await ask({ stream: true, messages })).body!.getReader();
      for (let i = 0; i < reads && !(await reader.read()).done; i++);
      await reader.cancel();
      expect(gateway.status().spentUsd).toBeCloseTo(guess, 12);
      // The log only says what is known.
      expect(records[0]).toMatchObject({ target: A, costUsd: null, costSource: null, completionTokens: null });
      expect((await ask({ messages })).status).toBe(402);
    });

    it("counts tool definitions, all choices, and a whole reply without usage", async () => {
      const choice = (index: number) => ({ index, message: { role: "assistant", content: "z".repeat(200) }, finish_reason: "stop" });
      const up = await upstream((res) => sendJson(res, 200, completion("", { choices: [choice(0), choice(1)], usage: undefined })));
      const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
      const tools = [{ type: "function", function: { name: "f", description: "d".repeat(4000) } }];
      await ask({ messages: [{ role: "user", content: "hi" }], tools });
      expect(gateway.status().spentUsd).toBeCloseTo((((2 + JSON.stringify(tools).length) / 4) * 0.15 + 100 * 0.6) / 1e6, 12);
    });

    it("not when nobody started to answer", async () => {
      const up = await upstream((res) => sendStream(res, [event(chunk({ role: "assistant" })), event({ error: { message: "no" } })]));
      const { ask, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
      expect((await ask({ stream: true, messages })).status).toBe(502);
      expect(gateway.status().spentUsd).toBe(0);
    });
  });

  it("wants its key when it has one, and tells strangers nothing about the traffic", async () => {
    const up = await upstream(ok("x"));
    const { ask, records, gateway } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { apiKey: "secret" });
    const withKey = (authorization?: string) => ({ headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) } });
    for (const wrong of [undefined, "Bearer nope", "Bearer secret2", "secret", "Basic secret"]) {
      const res = await ask({}, withKey(wrong));
      expect(res.status).toBe(401);
      expect((await errorOf(res)).code).toBe("invalid_api_key");
    }
    expect(records).toHaveLength(0);
    expect((await ask({}, withKey("bearer secret"))).status).toBe(200);
    expect(await (await gateway.handle(new Request("http://x/health"))).json()).toEqual({ status: "ok" });
    expect(await (await gateway.handle(new Request("http://x/health", withKey("Bearer secret")))).json()).toMatchObject({ status: "ok", requests: 1 });
    expect((await gateway.handle(new Request("http://x/v1/models"))).status).toBe(401);
  });

  it.each([
    ["broken JSON", '{"messages": [', "invalid_json"],
    ["a list", "[]", "invalid_body"],
    ["null", "null", "invalid_body"],
    ["no messages", '{"model":"auto"}', "invalid_messages"],
    ["empty messages", '{"messages":[]}', "invalid_messages"],
    ["a message that is null", '{"messages":[null]}', "invalid_messages"],
    ["a model that is not text", '{"model":7,"messages":[{"role":"user","content":"x"}]}', "invalid_model"],
  ])("answers 400 to %s and still writes one record", async (_name, body, code) => {
    const { ask, records } = gatewayOver({});
    const res = await ask(body);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe(code);
    expect(records).toMatchObject([{ ok: false, status: 400 }]);
  });

  it("says what is supported on other paths and methods", async () => {
    const { gateway } = gatewayOver({});
    const get = (path: string, method = "GET") => gateway.handle(new Request(`http://x${path}`, { method }));
    for (const path of ["/v1/responses", "/v1/embeddings", "/v1/completions", "/v2/chat/completions"]) {
      const res = await get(path, "POST");
      expect(res.status).toBe(404);
      expect((await errorOf(res)).message).toContain("POST /v1/chat/completions");
    }
    expect((await get("/v1/chat/completions")).status).toBe(405);
    expect((await get("/models/")).status).toBe(200);
    expect(await (await get("/")).text()).toMatch(/^TejRouter is running.*\n$/);
  });

  it("survives a log that throws or rejects, and a router lookup that throws", async () => {
    const up = await upstream(ok("x"));
    const onRecord = vi.fn<(r: TrafficRecord) => void>().mockImplementationOnce(() => { throw new Error("disk full"); }).mockImplementation((async () => { throw new Error("disk full"); }) as never);
    const { ask } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { onRecord });
    expect((await ask({})).status).toBe(200);
    expect((await ask({})).status).toBe(200);
    const broken = gatewayOver({}, { resolve: () => { throw new Error("no env"); } });
    expect((await broken.ask({})).status).toBe(502);
    expect(broken.records).toHaveLength(1);
  });

  describe("prompts in error messages", () => {
    const secret = "Patient John Doe:\nhas \"HIV\" since 2019";
    const messages = [{ role: "system", content: "You are a careful assistant." }, { role: "user", content: [{ type: "text", text: secret }] }];
    const told = JSON.stringify([{ type: "string_type", loc: ["body", "messages", 0], msg: "Input should be a valid string", input: messages[1] }]);
    const quoting: [string, Answer, number, string][] = [
      ["a refusal", (res) => sendJson(res, 400, { error: { message: `Flagged: ${secret}`, type: "invalid_request_error", code: "content_policy" } }), 400, "HTTP 400 content_policy"],
      ["a validation error", (res) => sendJson(res, 422, { detail: JSON.parse(told) }), 422, "HTTP 422"],
      ["a server error", (res) => sendJson(res, 500, { error: { message: `Could not parse ${JSON.stringify(secret)}`, code: 500 } }), 502, "HTTP 500"],
      ["an error in a 200 reply", (res) => sendJson(res, 200, { error: { message: `Could not parse ${secret}`, code: 503, type: "overloaded" } }), 502, "error 503 overloaded"],
      ["an error in the middle of a stream", (res) => sendStream(res, [event(chunk({ content: "a" })), event({ error: { message: `Could not go on: ${secret}` } })]), 200, "error"],
    ];
    it.each(quoting)("stay out of the log on %s, but reach the caller", async (_name, answer, status, brief) => {
      const up = await upstream(answer);
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
      const res = await ask({ stream: status === 200, messages });
      expect(res.status).toBe(status);
      expect(await res.text()).toContain("John Doe");
      const logged = JSON.stringify(records);
      for (const word of ["Patient", "John", "HIV", "2019"]) expect(logged).not.toContain(word);
      expect(records[0].failed[0]?.error ?? records[0].error).toBe(`${brief} (message left out: it may repeat part of the prompt)`);
    });

    it("are found behind the escapes of an error in an unknown shape", async () => {
      const up = await upstream((res) => void res.writeHead(422, { "content-type": "application/json" }).end('{"errors":[{"input":"\\u60a3\\u8005\\u5f20\\u4e09\\u786e\\u8bca\\u60a3\\u6709\\u764c\\u75c7\\u8bf7\\u5199\\u4fe1"}]}'));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
      await ask({ messages: [{ role: "user", content: "患者张三确诊患有癌症请写信" }] });
      expect(records[0].error).toBe("HTTP 422 (message left out: it may repeat part of the prompt)");
    });

    const scan = "https://files.example/patients/john-doe-hiv-scan.png?sig=abcdef0123456789";
    const elsewhere: [string, object, string][] = [
      ["a link to an image", { role: "user", content: [{ type: "image_url", image_url: { url: scan } }] }, `Failed to download image from ${scan}`],
      ["a file name", { role: "user", content: [{ type: "file", file: { filename: "john-doe-hiv-results.pdf", file_data: "data:application/pdf;base64,AAAA" } }] }, "Could not read john-doe-hiv-results.pdf"],
      ["what a function was called with", { role: "assistant", content: null, function_call: { name: "find", arguments: '{"patient":"john-doe-hiv"}' } }, 'Bad arguments {"patient":"john-doe-hiv"}'],
      ["reasoning that is sent back", { role: "assistant", content: "ok", reasoning_content: "The patient john-doe-hiv is ill" }, "Unexpected reasoning: The patient john-doe-hiv is ill"],
      ["text that starts like a data link", { role: "user", content: "data: john-doe-hiv since 2019" }, "Flagged: data: john-doe-hiv since 2019"],
      ["a pasted table", { role: "user", content: [{ type: "text", text: "data:\nname,age\njohn-doe-hiv,44" }] }, "Flagged: name,age john-doe-hiv,44"],
      ["a number", { role: "user", content: 4111111111111111 }, "Input should be a valid string, got 4111111111111111"],
      ["the name of a field", { role: "user", content: { "john-doe-hiv since 2019": true } }, "Unknown field john-doe-hiv since 2019"],
      ["a role that is none", { role: "patient john-doe-hiv is ill", content: "x" }, "Invalid value: 'patient john-doe-hiv is ill'"],
      ["text with HTML escapes", { role: "user", content: "What is John's \"HIV\" status?" }, "Flagged: What is John&#39;s &quot;HIV&quot; status?"],
      ["a few words of Chinese", { role: "user", content: "患者张三确诊患有癌症请写信给他的家人说明情况" }, "Input contains blocked words: 张三确诊患有癌症"],
      ["a short statement in Chinese", { role: "user", content: "请帮我写一封信，内容是李明得了艾滋病，需要请假两周。" }, "sensitive words detected: 李明得了艾滋病"],
      ["Chinese with a date in it", { role: "user", content: "请总结一下病历：2024年3月李明入院，已经通知家属。" }, "blocked: 2024年3月李明入院"],
      ["a few words of Korean", { role: "user", content: "다음 내용을 요약해 주세요: 김민수 전화번호 010-1234" }, "blocked: 김민수 전화번호"],
      ["a table sent as a document", { role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "name,email\njohn-doe-hiv,john@example.com" } }] }, "Blocked: john-doe-hiv,john@example.com"],
      ["a Chinese document", { role: "user", content: [{ type: "document", source: { type: "text", data: "患者李明华，身份证号一一零。\n诊断为艾滋病，已告知家属。" } }] }, "Blocked: 诊断为艾滋病，已告知家属"],
      ["text behind a data link", { role: "user", content: "data:image/png;base64,AAAA shows that john-doe-hiv is ill" }, "Blocked: shows that john-doe-hiv is ill"],
      ["a very short Chinese prompt", { role: "user", content: "自杀" }, "输入包含敏感词：自杀"],
      ["a quote that the log would cut off", { role: "user", content: "john-doe-hiv since 2019" }, `${"x ".repeat(145)}john-doe-hiv since 2019`],
      ["text behind escapes", { role: "user", content: "Пациент Иван Петров болен" }, "Bad input: john-doe-hiv \\u041f\\u0430\\u0446\\u0438\\u0435\\u043d\\u0442 \\u0418\\u0432\\u0430\\u043d \\u041f\\u0435\\u0442\\u0440\\u043e\\u0432"],
    ];
    it.each(elsewhere)("are found in %s", async (_name, message, said) => {
      const up = await upstream((res) => sendJson(res, 400, { error: { message: said } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
      expect((await errorOf(await ask({ messages: [message] }))).message).toBe(said);
      expect(records[0].error).toBe("HTTP 400 (message left out: it may repeat part of the prompt)");
    });

    it("are assumed in the error when the prompt is too long to search", async () => {
      const up = await upstream((res) => sendJson(res, 400, { error: { message: "maximum context length is 8192", code: "context_length_exceeded" } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
      await ask({ messages: [{ role: "user", content: "word ".repeat(200_000) }] });
      expect(records[0].failed[0].error).toBe("HTTP 400 context_length_exceeded (message left out: it may repeat part of the prompt)");
    });

    it("stay in the log with --record", async () => {
      const up = await upstream(quoting[0][1]);
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { record: true });
      await ask({ messages });
      expect(records[0].error).toBe(`HTTP 400: Flagged: ${secret}`);
    });

    it("do not cost the log an error next to a large file", async () => {
      const said = "The provider is overloaded, try again later";
      const up = await upstream((res) => sendJson(res, 503, { error: { message: said } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
      const bytes = "iVBORw0KGgoAAAANSUhEUg".repeat(15_000);
      const lines = bytes.replace(/.{76}/g, "$&\n");
      const files = [
        ...["data:image/png;base64,", "data:image;base64,", "data:image/*;base64,", "data:;base64,"].map((start) => ({ type: "image_url", image_url: { url: start + bytes } })),
        { type: "input_audio", input_audio: { data: lines, format: "wav" } },
      ];
      for (const f of files) await ask({ messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, f] }] });
      expect(records.map((r) => r.failed[0].error)).toEqual(files.map(() => `HTTP 503: ${said}`));
    });

    it("do not cost the log an error with a stock phrase of the language", async () => {
      const [asked, said] = ["帮我写一封邮件，通知客户系统正在维护，请稍后再试。", "该模型当前访问量过大，请稍后再试"];
      const up = await upstream((res) => sendJson(res, 503, { error: { message: said } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
      await ask({ messages: [{ role: "user", content: asked }] });
      expect(records[0].failed[0].error).toBe(`HTTP 503: ${said}`);
    });

    it("do not cost the log an error that says something else", async () => {
      const up = await upstream((res) => sendJson(res, 403, { error: { message: "Invalid API key: this key was disabled by its owner" } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
      for (const content of ["hi", "Is this key by the owner of the API?", secret]) await ask({ messages: [{ role: "user", content }] });
      for (const r of records) expect(r.failed[0].error).toBe("HTTP 403: Invalid API key: this key was disabled by its owner");
    });

    it("are not seen in the middle of the router's own words", async () => {
      const said = "Invalid API key. Error while mapping the latest opened image_url of a model.";
      const up = await upstream((res) => sendJson(res, 403, { error: { message: said } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { routes: routesTo(A) });
      for (const text of ["test", "ping", "open", "mode"]) await ask({ messages: [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } }] }] });
      expect(records.map((r) => r.failed[0].error)).toEqual(Array(4).fill(`HTTP 403: ${said}`));
    });

    it("hide a short prompt that is quoted whole", async () => {
      const up = await upstream((res) => sendJson(res, 400, { error: { message: 'Unsafe input: "hunter2"' } }));
      const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
      await ask({ messages: [{ role: "user", content: "hunter2" }] });
      expect(records[0].error).not.toContain("hunter2");
    });

    it("do not come from a body that is not JSON either", async () => {
      const { ask, records } = gatewayOver({});
      const res = await ask('{"messages":[{"role":"user","content": My password is hunter2}]}');
      expect((await errorOf(res)).message).toMatch(/^The request body is not valid JSON: /);
      expect(records[0].error).toBe("The request body is not valid JSON.");
    });
  });

  it("records prompts and replies only when both are plain and complete", async () => {
    const cut = completion("cut sho");
    cut.choices[0].finish_reason = "length";
    const replies = [completion("done"), cut, completion("a cat")];
    const up = await upstream((res, _b, call) => sendJson(res, 200, replies[call - 1]));
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { record: true });
    await ask({ messages: [{ role: "developer", content: "Be brief" }, { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] });
    await ask({});
    await ask({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/cat.png" } }] }] });
    expect(records[0]).toMatchObject({ messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "a\nb" }], reply: "done" });
    expect(records[1].messages).toHaveLength(1);
    expect(records[1].reply).toBeUndefined();
    expect(records[2].messages).toBeUndefined();
    expect(records[2].reply).toBeUndefined();
  });

  it("keeps many requests at once apart", async () => {
    const up = await upstream(async (res, body) => {
      const said = (body.messages as { content: string }[])[0].content;
      await sleep(Math.random() * 20);
      if (body.stream) sendStream(res, streamed([said, "!"]));
      else sendJson(res, 200, completion(`${said}!`));
    });
    const { ask, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) }, { record: true });
    const replies = await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        const res = await ask({ stream: i % 2 === 0, messages: [{ role: "user", content: `n${i}` }] });
        return i % 2 === 0 ? (await readStrictly(res)).content : (await res.json()).choices[0].message.content;
      }),
    );
    expect(replies).toEqual(Array.from({ length: 60 }, (_, i) => `n${i}!`));
    expect(new Set(records.map((r) => r.id)).size).toBe(60);
    for (const r of records) expect(r.reply).toBe(`${r.messages![0].content}!`);
  });
});

describe("leaks", () => {
  it("leaves nothing behind after 200 requests: no listeners, timers or connections", async () => {
    const answers: Answer[] = [ok("x"), (res) => sendStream(res, streamed(["x"])), down, (res) => sendStream(res, [event({ error: { message: "no" } })])];
    const first = await upstream((res, body, call) => answers[(call - 1) % 4](res, body, call));
    const second = await upstream((res, body) => (body.stream ? sendStream(res, streamed(["y"])) : ok("y")(res)) as never);
    const { gateway, records } = gatewayOver({ openrouter: routerAt("openrouter", first.url), requesty: routerAt("requesty", second.url) });
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const before = timers();
    // One signal for every request, as when a client shares one across its calls.
    const { signal } = new AbortController();
    for (let i = 0; i < 200; i++) {
      const req = new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "auto", stream: i % 4 === 1 || i % 4 === 3, messages: [{ role: "user", content: "hi" }] }) });
      Object.defineProperty(req, "signal", { value: signal });
      const res = await gateway.handle(req);
      expect(res.status).toBe(200);
      await res.text();
    }
    expect(records).toHaveLength(200);
    expect(records.every((r) => r.ok)).toBe(true);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    // Every connection was read to the end, so it was used again.
    expect(first.opened + second.opened).toBeLessThanOrEqual(8);
    await vi.waitFor(() => expect(timers() - before).toBeLessThanOrEqual(2));
  });

  it("stops every stream a caller walked away from", async () => {
    const up = await upstream((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => res.write(event(chunk({ content: "more " }))), 5);
      res.on("close", () => clearInterval(t));
    });
    const { gateway, records } = gatewayOver({ openrouter: routerAt("openrouter", up.url) });
    const { signal } = new AbortController();
    for (let i = 0; i < 20; i++) {
      const req = new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] }) });
      Object.defineProperty(req, "signal", { value: signal });
      const reader = (await gateway.handle(req)).body!.getReader();
      await reader.read();
      await reader.cancel();
    }
    expect(records.filter((r) => r.cancelled)).toHaveLength(20);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    await vi.waitFor(() => expect(up.cut).toBe(20));
  });
});
