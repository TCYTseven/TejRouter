import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chunk, completion, event, routerAt, sendJson, sendStream, sleep, startUpstream, streamed, type Answer, type Upstream } from "@/test/upstream";
import { createGateway, type Gateway, type GatewayOptions } from "./gateway";
import { serveGateway, type GatewayServer } from "./http";
import type { TrafficRecord } from "./types";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function serve(gateway: Gateway, host = "127.0.0.1"): Promise<GatewayServer> {
  const s = await serveGateway(gateway, { host, port: 0 });
  cleanup.push(() => s.close(0));
  return s;
}

async function serving(answer: Answer, opts: Partial<GatewayOptions> = {}) {
  const up: Upstream = await startUpstream(answer);
  cleanup.push(() => up.close());
  const records: TrafficRecord[] = [];
  const gateway = createGateway({
    routes: { version: 1, createdAt: "", default: { to: "openrouter=m", fallbacks: [] }, routes: {} },
    resolve: (id) => routerAt(id, up.url),
    timeoutMs: 2000,
    onRecord: (r) => records.push(r),
    ...opts,
  });
  return { up, records, server: await serve(gateway) };
}

/** A gateway that repeats what it was sent. */
const echo: Gateway = {
  handle: async (req) => Response.json({ method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get("authorization"), body: await req.text() }),
  status: () => ({ requests: 0, answered: 0, spentUsd: 0, maxSpendUsd: null, coolingDown: [] }),
};

const JSON_TYPE = { "content-type": "application/json" };
const ask = (body: object = {}) => ({ method: "POST", headers: JSON_TYPE, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }) });

/** A request with headers fetch would not send as asked, such as Host. */
function raw(url: string, headers: OutgoingHttpHeaders, method = "GET", body = ""): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("serveGateway", () => {
  it("serves whole and streamed replies on a real port", async () => {
    const { server, records } = await serving((res, body) => (body.stream ? sendStream(res, streamed(["héllo ", "日本"])) : sendJson(res, 200, completion("hi"))));
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const whole = await fetch(`${server.url}/v1/chat/completions`, ask());
    expect(await whole.json()).toEqual(completion("hi"));
    const stream = await fetch(`${server.url}/v1/chat/completions`, ask({ stream: true }));
    expect(stream.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(await stream.text()).toBe(streamed(["héllo ", "日本"]).filter((e) => !e.includes("usage")).join(""));
    expect(records.map((r) => r.ok)).toEqual([true, true]);
  });

  it("hands each chunk to the caller as it comes, not at the end", async () => {
    let more = () => {};
    const { server } = await serving(async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event(chunk({ content: "first" })));
      await new Promise<void>((resolve) => (more = resolve));
      res.end(event(chunk({}, "stop")) + event("[DONE]"));
    });
    const reader = (await fetch(`${server.url}/v1/chat/completions`, ask({ stream: true }))).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toContain("first");
    more();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += Buffer.from(r.value).toString();
    expect(rest).toMatch(/\[DONE\]\n\n$/);
  });

  it("sends a kind in any language as a header", async () => {
    const { server } = await serving((res) => sendJson(res, 200, completion("x")), {
      routes: { version: 1, createdAt: "", default: { to: "openrouter=m", fallbacks: [] }, routes: { 日本語の質問: { to: "openrouter=モデル", fallbacks: [] } } },
    });
    const res = await fetch(`${server.url}/v1/chat/completions`, ask({ model: "tejrouter/日本語の質問" }));
    expect(res.status).toBe(200);
    expect(decodeURIComponent(res.headers.get("x-tejrouter-kind")!)).toBe("日本語の質問");
    expect(decodeURIComponent(res.headers.get("x-tejrouter-target")!)).toBe("openrouter=モデル");
  });

  it("aborts the upstream call when the caller disconnects, before and during the reply", async () => {
    const { server, up, records } = await serving((res, body) => {
      if (!body.stream) return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => res.write(event(chunk({ content: "x" }))), 5);
      res.on("close", () => clearInterval(t));
    });
    const waiting = new AbortController();
    const reply = fetch(`${server.url}/v1/chat/completions`, { ...ask(), signal: waiting.signal });
    await vi.waitFor(() => expect(up.seen).toHaveLength(1));
    waiting.abort();
    await expect(reply).rejects.toThrow();
    await vi.waitFor(() => expect(records).toHaveLength(1));

    const reading = new AbortController();
    const reader = (await fetch(`${server.url}/v1/chat/completions`, { ...ask({ stream: true }), signal: reading.signal })).body!.getReader();
    await reader.read();
    reading.abort();
    await expect(reader.read()).rejects.toThrow();
    await vi.waitFor(() => expect(records).toHaveLength(2));
    await vi.waitFor(() => expect(up.cut).toBe(2));
    expect(records.map((r) => [r.cancelled, r.status])).toEqual([[true, 499], [true, 200]]);
  });

  it("reads from the router only as fast as the caller does", async () => {
    let sent = 0;
    const big = event(chunk({ content: "x".repeat(64 * 1024) }));
    const { server, records } = await serving(async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let go = () => {};
      for (const e of ["drain", "close"]) res.on(e, () => go());
      for (let i = 0; i < 1000 && !res.destroyed; i++) {
        sent++;
        if (!res.write(big)) await new Promise<void>((resolve) => (go = resolve));
      }
      res.end();
    }, { timeoutMs: 5000 });
    const { hostname, port } = new URL(server.url);
    const body = JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] });
    const socket = connect(Number(port), hostname);
    socket.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: ${hostname}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await new Promise((resolve) => socket.once("readable", resolve));
    let before = -1;
    while (sent !== before) {
      before = sent;
      await sleep(100);
    }
    expect(sent).toBeLessThan(600); // Of 1000 chunks, 64 MB: the rest waits in the router.
    socket.destroy();
    await vi.waitFor(() => expect(records).toHaveLength(1));
    expect(records[0].cancelled).toBe(true);
  });

  it("passes on method, path, body and key, and nothing else about the caller", async () => {
    const server = await serve(echo);
    const res = await fetch(`${server.url}/v1/x?y=1`, { method: "POST", headers: { ...JSON_TYPE, authorization: "Bearer k" }, body: '{"é":1}' });
    expect(await res.json()).toEqual({ method: "POST", path: "/v1/x", authorization: "Bearer k", body: '{"é":1}' });
    const head = await fetch(server.url, { method: "HEAD" });
    expect([head.status, await head.text()]).toEqual([200, ""]);
  });

  it("explains a port that is taken", async () => {
    const server = await serve(echo);
    await expect(serveGateway(echo, { host: "127.0.0.1", port: Number(new URL(server.url).port) })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("answers 500 when the gateway itself breaks, and keeps running", async () => {
    const server = await serve({ ...echo, handle: async () => { throw new Error("bug"); } });
    for (let i = 0; i < 2; i++) {
      const res = await fetch(server.url);
      expect([res.status, (await res.json()).error.code]).toEqual([500, "internal_error"]);
    }
  });
});

describe("guards", () => {
  it.each(["https://evil.example", "http://localhost.evil.example", "http://192.168.1.4:3000", "null", "file://", "http://127.0.0.1@evil.example", "chrome-extension://abc"])("refuses the web origin %s", async (origin) => {
    const server = await serve(echo);
    const res = await raw(server.url, { ...JSON_TYPE, origin }, "POST", "{}");
    expect([res.status, JSON.parse(res.text).error.code]).toEqual([403, "forbidden_origin"]);
    expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control"))).toEqual([]);
  });

  it.each(["http://localhost:3000", "http://127.0.0.1", "http://[::1]:5173", "https://app.localhost"])("takes the local origin %s, without opening it to pages", async (origin) => {
    const server = await serve(echo);
    const res = await raw(server.url, { ...JSON_TYPE, origin }, "POST", "{}");
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it.each([
    ["localhost:4141", 200],
    ["LOCALHOST", 200],
    ["127.0.0.1:4141", 200],
    ["[::1]:4141", 200],
    ["[::1]", 200],
    ["192.168.1.20", 200],
    ["host.docker.internal:4141", 200],
    ["evil.example:4141", 403],
    ["127.0.0.1.nip.io", 403],
    ["localhost.evil.example", 403],
    ["evil.example#localhost", 403],
  ])("answers a request for the host %j with %i", async (host, status) => {
    const server = await serve(echo);
    expect((await raw(server.url, { host })).status).toBe(status);
  });

  it("takes any host name when it was told to listen beyond this machine, but no foreign page", async () => {
    const server = await serve(echo, "0.0.0.0");
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect((await raw(server.url, { host: "tejrouter.lan" })).status).toBe(200);
    expect((await raw(server.url, { host: "tejrouter.lan", origin: "http://tejrouter.lan" })).status).toBe(403);
  });

  it("listens on the IPv6 loopback too", async (ctx) => {
    let server: GatewayServer;
    try {
      server = await serve(echo, "::1");
    } catch {
      return ctx.skip(); // This machine has no IPv6.
    }
    expect(server.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
    expect((await fetch(server.url)).status).toBe(200);
    expect((await raw(server.url, { host: "evil.example" })).status).toBe(403);
  });

  it.each([undefined, "text/plain", "application/x-www-form-urlencoded", "text/plain; application/json"])("refuses a POST with the content type %s", async (type) => {
    const server = await serve(echo);
    const res = await raw(server.url, type ? { "content-type": type } : {}, "POST", '{"messages":[]}');
    expect([res.status, JSON.parse(res.text).error.code]).toEqual([415, "unsupported_media_type"]);
  });

  it("takes a body of up to 32 MB and tells the caller when one is larger", async () => {
    const server = await serve({ ...echo, handle: async (req) => Response.json({ size: (await req.arrayBuffer()).byteLength }) });
    const limit = 32 * 1024 * 1024;
    const post = (size: number) => fetch(server.url, { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: new Uint8Array(size) });
    expect(await (await post(limit)).json()).toEqual({ size: limit });
    const res = await post(limit + 1);
    expect([res.status, (await res.json()).error.code]).toEqual([413, "request_too_large"]);
  });
});

describe("close", () => {
  it("ends idle keep-alive connections at once", async () => {
    const server = await serveGateway(echo, { host: "127.0.0.1", port: 0 });
    await (await fetch(server.url)).text();
    const started = performance.now();
    await server.close();
    expect(performance.now() - started).toBeLessThan(500);
    await expect(fetch(server.url)).rejects.toThrow();
  });

  it("lets a reply in progress finish, then closes without waiting for the connection to idle out", async () => {
    const { server, records } = await serving(async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const p of streamed(["a", "b", "c"])) {
        res.write(p);
        await sleep(30);
      }
      res.end();
    });
    const res = await fetch(`${server.url}/v1/chat/completions`, ask({ stream: true }));
    const text = res.text();
    const started = performance.now();
    await server.close();
    expect(performance.now() - started).toBeLessThan(1500);
    expect(await text).toMatch(/\[DONE\]\n\n$/);
    expect(records[0].ok).toBe(true);
  });

  it("cuts a reply that takes too long, and it is on record by then", async () => {
    const { server, records, up } = await serving((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event(chunk({ content: "x" })));
    });
    const res = await fetch(`${server.url}/v1/chat/completions`, ask({ stream: true }));
    const text = res.text();
    text.catch(() => {});
    await server.close(50);
    expect(records).toMatchObject([{ cancelled: true }]);
    await expect(text).rejects.toThrow();
    await vi.waitFor(() => expect(up.cut).toBe(1));
  });
});

describe("over time", () => {
  it("answers 200 requests in a row over a handful of connections, then lets go of them", async () => {
    const { server, up, records } = await serving((res, body) => (body.stream ? sendStream(res, streamed(["x"])) : sendJson(res, 200, completion("x"))));
    let callers = 0;
    server.server.on("connection", (s) => {
      callers++;
      s.on("close", () => callers--);
    });
    for (let i = 0; i < 200; i++) await (await fetch(`${server.url}/v1/chat/completions`, ask({ stream: i % 2 === 0 }))).text();
    expect(records.filter((r) => r.ok)).toHaveLength(200);
    expect(up.opened).toBeLessThanOrEqual(4);
    await server.close();
    await vi.waitFor(() => expect(callers).toBe(0));
  });
});
