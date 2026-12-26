import { afterEach, describe, expect, it } from "vitest";
import { getProviderSpec } from "@/lib/providers/registry";
import { event, routerAt, sendJson, sendStream, startUpstream, type Answer, type Upstream } from "@/test/upstream";
import { callAsChat, cannotHonour, plainMessages, type ChatBody } from "./adapt";

const ramp = getProviderSpec("ramp")!;
const practice = getProviderSpec("sim-greedy")!;
const user = { role: "user", content: "hi" };

describe("cannotHonour", () => {
  const refused = (more: ChatBody, spec = ramp) => cannotHonour({ messages: [user], ...more }, spec);

  it("takes a plain chat, and settings that only spell out the default", () => {
    expect(refused({ model: "auto", stream: true, stream_options: { include_usage: true }, temperature: 0, max_tokens: 100, max_completion_tokens: null, user: "u-1" })).toBeNull();
    expect(refused({ n: 1, top_p: 1, presence_penalty: 0, frequency_penalty: 0, logprobs: false, stop: null, tools: [], tool_choice: "auto", logit_bias: {}, response_format: { type: "text" }, modalities: ["text"] })).toBeNull();
  });

  it("names everything it would have to leave out", () => {
    const more = { n: 2, top_p: 0.9, stop: ["\n"], logprobs: true, response_format: { type: "json_object" }, tools: [{}], parallel_tool_calls: false, reasoning_effort: "low", toString: 1 };
    expect(refused(more)).toBe("n, top_p, stop, logprobs, response_format, tools, reasoning_effort, toString");
    expect(refused({ temperature: "0.2" })).toBe("temperature");
  });

  it("refuses a seed only where there is none to set, and `store` always, since dropping store: false would keep the reply", () => {
    expect(refused({ seed: 7 })).toBe("seed");
    expect(refused({ seed: 7 }, practice)).toBeNull();
    expect(refused({ store: false })).toBe("store");
  });
});

describe("plainMessages", () => {
  it("reads text parts and developer messages, and lets a reply be sent back as it came", () => {
    const messages = [
      { role: "developer", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
      { role: "user", content: "q" },
      { role: "assistant", content: "x", refusal: null, annotations: [], tool_calls: [], reasoning: "hm" },
      { role: "assistant", content: null },
    ];
    expect(plainMessages(messages)).toEqual({ messages: [{ role: "system", content: "a\nb" }, { role: "user", content: "q" }, { role: "assistant", content: "x" }, { role: "assistant", content: "" }] });
  });

  it.each([
    [{ role: "tool", tool_call_id: "c", content: "4" }, "tool messages"],
    [{ role: "constructor", content: "4" }, "constructor messages"],
    [{ role: "assistant", content: null, tool_calls: [{ id: "c" }] }, "tool_calls in messages"],
    [{ role: "user", content: "x", name: "ann" }, "name in messages"],
    [{ role: "user", content: [{ type: "text", text: "x" }, { type: "input_audio" }] }, "images or files in messages"],
    [{ role: "user", content: [null] }, "images or files in messages"],
  ])("refuses %j", (message, problem) => {
    expect(plainMessages([message])).toEqual({ problem });
  });
});

describe("callAsChat on a Responses API router", () => {
  const open: Upstream[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((u) => u.close()));
  });

  async function call(answer: Answer, body: ChatBody) {
    const up = await startUpstream(answer);
    open.push(up);
    const res = callAsChat(routerAt("ramp", up.url), "gpt-5.6-sol", { messages: [user], ...body }, new AbortController().signal);
    return { up, res };
  }

  const reply = { id: "resp_1", object: "response", status: "completed", model: "gpt-5.6-sol-2026", output: [{ type: "message", content: [{ type: "output_text", text: "4" }] }], usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15, cost: 0.002, output_tokens_details: { reasoning_tokens: 2 } } };

  it("answers with a chat completion", async () => {
    const { up, res } = await call((r) => sendJson(r, 200, reply, { "x-request-id": "abc" }), { messages: [{ role: "system", content: "Be brief" }, user], max_completion_tokens: 50, max_tokens: 9, user: "u-1" });
    const got = await res;
    expect(await got.json()).toEqual({
      id: expect.stringMatching(/^chatcmpl-/),
      object: "chat.completion",
      created: expect.any(Number),
      model: "gpt-5.6-sol-2026",
      choices: [{ index: 0, message: { role: "assistant", content: "4", refusal: null }, finish_reason: "stop", logprobs: null }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, cost: 0.002, completion_tokens_details: { reasoning_tokens: 2 } },
    });
    expect(up.seen[0]).toMatchObject({ path: "/v1/responses", body: { instructions: "Be brief", max_output_tokens: 50 } });
    // What was left out is said, not hidden.
    expect(got.headers.get("x-tejrouter-ignored")).toBe("user");
    expect(got.headers.get("x-request-id")).toBe("abc");
  });

  it("answers with a stream of chunks", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_1", model: "gpt-5.6-sol", status: "in_progress" } },
      { type: "response.output_text.delta", delta: "Zü" },
      { type: "response.output_text.delta", delta: "rich" },
      { type: "response.incomplete", response: { ...reply, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
    ];
    const { res } = await call((r) => sendStream(r, events.map(event)), { stream: true });
    const data = (await (await res).text()).trimEnd().split("\n\n").map((e) => e.slice(6));
    expect(data.pop()).toBe("[DONE]");
    const chunks = data.map((d) => JSON.parse(d));
    expect(chunks.map((c) => c.choices[0]?.delta)).toEqual([{ role: "assistant", content: "" }, { content: "Zü" }, { content: "rich" }, {}, undefined]);
    expect(chunks[3]).toMatchObject({ object: "chat.completion.chunk", model: "gpt-5.6-sol-2026", choices: [{ index: 0, finish_reason: "length" }] });
    expect(chunks[4]).toMatchObject({ choices: [], usage: { prompt_tokens: 12, cost: 0.002 } });
    expect(new Set(chunks.map((c) => c.id)).size).toBe(1);
  });

  it("passes on the router's own refusal, status and Retry-After", async () => {
    const error = { error: { message: "x".repeat(900), code: "slow_down" } };
    for (const stream of [false, true]) {
      const { res } = await call((r) => sendJson(r, 429, error, { "retry-after": "7" }), { stream });
      const got = await res;
      expect([got.status, got.headers.get("retry-after")]).toEqual([429, "7"]);
      expect(await got.json()).toEqual(error);
    }
  });

  it("says so when the router refused the temperature and answered without it", async () => {
    const { up, res } = await call((r, body) => ("temperature" in body ? sendJson(r, 400, { error: { message: "Unsupported parameter: temperature" } }) : sendJson(r, 200, reply)), { temperature: 0.3 });
    const got = await res;
    expect(got.status).toBe(200);
    expect(got.headers.get("x-tejrouter-ignored")).toBe("temperature");
    expect(up.seen).toHaveLength(2);
  });

  it("says so when the router takes no output limit as low as the one asked for", async () => {
    const ignored = async (body: ChatBody) => {
      const { up, res } = await call((r) => sendJson(r, 200, reply), body);
      return [(await res).headers.get("x-tejrouter-ignored"), up.seen[0].body.max_output_tokens];
    };
    expect(await ignored({ max_tokens: 1 })).toEqual(["max_tokens", 16]);
    expect(await ignored({ max_completion_tokens: 15, max_tokens: 100, user: "u-1" })).toEqual(["user, max_completion_tokens", 16]);
    expect(await ignored({ max_tokens: 16 })).toEqual([null, 16]);
    expect(await ignored({})).toEqual([null, undefined]);
    const { signal } = new AbortController();
    const practised = await callAsChat(routerAt("sim-greedy", "sim://greedy"), "sim/auto", { messages: [user], max_tokens: 1 }, signal);
    expect(practised.headers.get("x-tejrouter-ignored")).toBeNull();
  });

  it("hands the caller's signal straight to the transport, so that nothing outlives the call", async () => {
    const { signal } = new AbortController();
    const used: unknown[] = [];
    const transport = (async (_url: unknown, init?: RequestInit) => {
      used.push(init?.signal);
      return Response.json(reply);
    }) as typeof fetch;
    await callAsChat(routerAt("ramp", "http://x", { fetch: transport }), "m", { messages: [user] }, signal);
    expect(used).toHaveLength(1);
    expect(used[0]).toBe(signal);
  });

  it("rejects when the stream fails before any text, and breaks the stream when it fails after", async () => {
    const failed = { type: "response.failed", response: { status: "failed", error: { message: "out of memory" } } };
    await expect((await call((r) => sendStream(r, [event(failed)]), { stream: true })).res).rejects.toThrow("out of memory");
    const { res } = await call((r) => sendStream(r, [event({ type: "response.output_text.delta", delta: "a" }), event(failed)]), { stream: true });
    await expect((await res).text()).rejects.toThrow("out of memory");
  });

  it("leaves out usage it was not told", async () => {
    const { res } = await call((r) => sendJson(r, 200, { ...reply, usage: undefined }), {});
    expect(await (await res).json()).not.toHaveProperty("usage");
  });
});
