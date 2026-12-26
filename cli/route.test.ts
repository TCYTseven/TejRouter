import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { TrafficRecord } from "@/lib/gateway/types";
import { parseRoutes } from "@/lib/routes";
import { completion, sendJson, startUpstream, type Upstream } from "@/test/upstream";
import { main } from "./main";
import { requestLine, startServer, usableRoutes } from "./serve";

/** learn, route, serve, usage and collect, from a run to the next tasks file. */

const dir = mkdtempSync(path.join(tmpdir(), "tejrouter-route-"));
const file = (name: string) => path.join(dir, name);
const KINDS = {
  support: "The customer asks for a refund of a late order",
  sql: "Write a select query that joins the tables and groups by month",
} as const;

let good: Upstream;
let bad: Upstream;

beforeAll(async () => {
  // "small" only knows support; "large" knows both and costs 20 times as much.
  good = await startUpstream((res, body) => {
    const text = JSON.stringify(body.messages);
    const small = body.model === "small";
    const right = text.includes("refund") || !small;
    sendJson(res, 200, completion(right ? "42" : "no idea", { model: body.model, usage: { prompt_tokens: 10, completion_tokens: 5, cost: small ? 0.001 : 0.02 } }));
  });
  bad = await startUpstream((res) => sendJson(res, 503, { error: { message: "overloaded" } }));
  Object.assign(process.env, {
    TEJROUTER_RUNS_DIR: file("runs"),
    TEJROUTER_TRAFFIC_DIR: file("traffic"),
    OPENROUTER_API_KEY: "k1",
    OPENROUTER_BASE_URL: good.url,
    REQUESTY_API_KEY: "k2",
    REQUESTY_BASE_URL: bad.url,
  });
  const tasks = Object.entries(KINDS).flatMap(([category, text]) =>
    Array.from({ length: 30 }, (_, i) => ({ id: `${category}-${i}`, category, prompt: `${text}, case ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${i}`, expected: 42 })),
  );
  writeFileSync(file("tasks.jsonl"), tasks.map((t) => JSON.stringify(t)).join("\n"));
});
afterAll(async () => {
  for (const k of ["TEJROUTER_RUNS_DIR", "TEJROUTER_TRAFFIC_DIR", "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", "REQUESTY_API_KEY", "REQUESTY_BASE_URL"]) delete process.env[k];
  await Promise.all([good.close(), bad.close()]);
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

async function tejrouter(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  const code = await main(argv);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ask = (url: string, content: string, model = "tejrouter/auto", headers: Record<string, string> = {}) =>
  fetch(`${url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model, messages: [{ role: "user", content }] }) });

describe("from a run to routes", () => {
  it("learns where each kind of task goes and writes a file that serve can read", async () => {
    const bench = await tejrouter("bench", "--routers", "openrouter=small,openrouter=large", "--tasks", file("tasks.jsonl"), "--seed", "1", "--concurrency", "16", "--out", file("run.json"));
    expect(bench.code).toBe(0);
    expect(bench.out).toContain("Next: `tejrouter learn`");

    const r = await tejrouter("learn", "--out", file("routes.json"));
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toMatch(/Routing by kind of task got 100\.0% right at \$0\.0105 per answer on prompts it had not seen\./);
    expect(r.out).toContain("cost 48% less");
    expect(r.out).toMatch(/support\s+30\s+openrouter=small\s+100%/);
    expect(r.out).toContain(`tejrouter serve --routes ${file("routes.json")}`);
    const routes = parseRoutes(readFileSync(file("routes.json"), "utf8"));
    expect(routes.routes.support.to).toBe("openrouter=small");
    expect(routes.routes.sql.to).toBe("openrouter=large");
  });

  it("prints the same as JSON, and says when it replaces a file", async () => {
    const json = JSON.parse((await tejrouter("learn", file("run.json"), "--out", file("routes.json"), "--json")).out);
    expect(json).toMatchObject({ strategy: "by-kind", savedTo: file("routes.json"), tasks: 60 });
    expect((await tejrouter("learn", file("run.json"), "--out", file("routes.json"))).out).toContain(`Routes replaced in ${file("routes.json")}`);
  });

  it("learns from a run saved before prompts were kept, given the tasks file", async () => {
    const run = JSON.parse(readFileSync(file("run.json"), "utf8"));
    for (const t of run.tasks) delete t.prompt;
    writeFileSync(file("old.json"), JSON.stringify(run));
    expect(await tejrouter("learn", file("old.json"), "--out", file("x.json"))).toMatchObject({ code: 2, err: expect.stringContaining("--tasks <file>") });
    expect((await tejrouter("learn", file("old.json"), "--tasks", file("tasks.jsonl"), "--out", file("x.json"))).code).toBe(0);
    writeFileSync(file("another.jsonl"), '{"prompt": "What is 2+2?", "expected": 4}');
    expect(await tejrouter("learn", file("old.json"), "--tasks", file("another.jsonl"), "--out", file("x.json"))).toMatchObject({ code: 2, err: expect.stringContaining("is not the file this run used") });
  });

  it("rejects options it cannot use", async () => {
    expect(await tejrouter("learn", file("run.json"), "--prefer", "vibes")).toMatchObject({ code: 2, err: expect.stringContaining("--prefer must be cost, speed or accuracy") });
    expect(await tejrouter("learn", file("run.json"), "--max-loss", "200")).toMatchObject({ code: 2, err: expect.stringContaining("--max-loss must be a number of points") });
  });

  it("shows where a prompt would go without sending it", async () => {
    const before = good.seen.length;
    const r = await tejrouter("route", "The customer asks for a refund of a broken order", "--routes", file("routes.json"));
    expect(r.out).toContain("This looks like support, so it goes to openrouter=small.");
    expect(r.out).toContain("100% of 30 support tasks right at $0.001 per answer");
    expect((await tejrouter("route", "Compose a haiku", "--routes", file("routes.json"))).out).toContain("No kind of task is a clear match, so it goes to the default: openrouter=large.");
    expect(good.seen).toHaveLength(before);
    expect(await tejrouter("route", "--routes", file("routes.json"))).toMatchObject({ code: 2 });
    expect(await tejrouter("route", "hi", "--routes", file("nope.json"))).toMatchObject({ code: 2, err: expect.stringContaining("Could not read the routes file") });
  });
});

describe("serve, usage and collect", () => {
  it("has nothing to show before the first request", async () => {
    expect((await tejrouter("usage")).out).toContain("No requests in the last 30 days");
    expect(await tejrouter("collect", "--out", file("t0.jsonl"))).toMatchObject({ code: 1 });
  });

  it("follows the routes, fails over, and logs what happened", async () => {
    const seen: TrafficRecord[] = [];
    const s = await startServer({ routes: file("routes.json"), port: "0", record: true }, (r) => seen.push(r));
    try {
      const a = await ask(s.url, `${KINDS.support}, case one`);
      expect(a.headers.get("x-tejrouter-target")).toBe("openrouter=small");
      expect((await a.json()).choices[0].message.content).toBe("42");
      expect((await ask(s.url, `${KINDS.sql}, case one`)).headers.get("x-tejrouter-target")).toBe("openrouter=large");
      expect((await ask(s.url, "hello", "gpt-4o")).status).toBe(404);
      expect(s.requests).toBe(3);
      expect(s.spentUsd).toBeCloseTo(0.021, 6);
    } finally {
      await s.close();
    }
    const over = await startServer({ routers: "requesty=any,openrouter=large", port: "0", record: true }, (r) => seen.push(r));
    try {
      const r = await ask(over.url, "What is six times seven?");
      expect(r.status).toBe(200);
      expect(r.headers.get("x-tejrouter-target")).toBe("openrouter=large");
    } finally {
      await over.close();
    }
    expect(requestLine(seen[0])).toMatch(/support → openrouter=small {2}\d.* {2}\$0\.001$/);
    expect(requestLine(seen[2])).toContain("failed (404)");
    expect(requestLine(seen[3])).toMatch(/default → openrouter=large .*\(after requesty=any: .*503/);
  });

  it("adds up the logged traffic", async () => {
    const r = await tejrouter("usage");
    expect(r.out).toContain("4 requests in the last 30 days: $0.0410");
    expect(r.out).toContain("1 request got an answer from a fallback after the first choice failed.");
    expect(r.out).toContain("the request was refused (1)");
    expect(r.out).toMatch(/openrouter=large\s+2\s+0\s+\$0\.0400/);
    expect(r.out).toMatch(/requesty=any\s+0\s+1/);
    expect(JSON.parse((await tejrouter("usage", "--json")).out)).toMatchObject({ requests: 4, answered: 3, rescued: 1 });
    expect((await tejrouter("usage", "--reference", "openrouter=openai/gpt-4o")).out).toContain("at the list price of openai/gpt-4o would have cost about");
    expect((await tejrouter("usage", "--reference", "openrouter=large")).out).toContain("The list price of openrouter=large is not known");
    expect(await tejrouter("usage", "--reference", "nope=x")).toMatchObject({ code: 2, err: expect.stringContaining('Unknown router "nope"') });
  });

  it("turns recorded traffic into tasks that bench can run, and never overwrites them", async () => {
    const r = await tejrouter("collect", "--out", file("traffic.jsonl"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Wrote 3 tasks");
    expect((await tejrouter("bench", "--tasks", file("traffic.jsonl"), "--routers", "openrouter=large", "--dry-run")).out).toMatch(/traffic\.jsonl\s+3/);
    expect(await tejrouter("collect", "--out", file("traffic.jsonl"))).toMatchObject({ code: 2, err: expect.stringContaining("already exists") });
  });

  it("lets a reference model write the expected answers", async () => {
    const r = await tejrouter("collect", "--out", file("checked.jsonl"), "--reference", "openrouter=large");
    expect(r.out).toContain("openrouter=large gave the same answer your app got on 3 of 3 (cost $0.0600).");
    expect(readFileSync(file("checked.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(await tejrouter("collect", "--out", file("y.jsonl"), "--reference", "martian=x")).toMatchObject({ code: 2, err: expect.stringContaining("needs MARTIAN_API_KEY in .env.local") });
    const capped = await tejrouter("collect", "--out", file("capped.jsonl"), "--reference", "openrouter=large", "--max-spend", "0");
    expect(capped).toMatchObject({ code: 1, out: expect.stringContaining("Stopped at the --max-spend limit") });
  });

  it("refuses to open up to other machines without a key, and explains a bad setup", async () => {
    await expect(startServer({ routers: "openrouter=large", host: "0.0.0.0", port: "0" })).rejects.toThrow(/Set TEJROUTER_SERVE_KEY first/);
    await expect(startServer({ routers: "openrouter=a", routes: "b" })).rejects.toThrow(/not both/);
    const s = await startServer({ routers: "openrouter=large", port: "0" });
    try {
      await expect(startServer({ routers: "openrouter=large", port: new URL(s.url).port })).rejects.toThrow(/is in use/);
    } finally {
      await s.close();
    }
    process.env.TEJROUTER_SERVE_KEY = "secret";
    const locked = await startServer({ routers: "openrouter=large", host: "0.0.0.0", port: "0" });
    try {
      const at = `http://127.0.0.1:${new URL(locked.url).port}`;
      expect((await ask(at, "hi")).status).toBe(401);
      expect((await ask(at, "hi", "tejrouter/auto", { authorization: "Bearer secret" })).status).toBe(200);
    } finally {
      delete process.env.TEJROUTER_SERVE_KEY;
      await locked.close();
    }
  });

  it("leaves out targets that have no key", () => {
    const file = parseRoutes(JSON.stringify({ default: { to: "martian=x", fallbacks: ["openrouter=large"] }, routes: { code: "martian=x", sql: "openrouter=small" } }));
    const { routes, problems } = usableRoutes(file);
    expect(routes.default).toEqual({ to: "openrouter=large", fallbacks: [] });
    expect(Object.keys(routes.routes)).toEqual(["sql"]);
    expect(problems).toEqual(["martian=x needs MARTIAN_API_KEY in .env.local"]);
    expect(() => usableRoutes(parseRoutes('{"default": "martian=x"}'))).toThrow(/No target of the default route can be called/);
  });
});
