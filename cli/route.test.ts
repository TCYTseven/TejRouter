import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseTasksFile } from "@/lib/bench/custom";
import { grade } from "@/lib/bench/graders";
import type { TrafficRecord } from "@/lib/gateway/types";
import { parseRoutes } from "@/lib/routes";
import { completion, sendJson, sleep, startUpstream, type Upstream } from "@/test/upstream";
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

/** Start a command and see what it prints while it runs. */
function start(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  return { out, err, code: main(argv) };
}

async function tejrouter(...argv: string[]) {
  const { out, err, code } = start(...argv);
  return { code: await code, out: out.join("\n"), err: err.join("\n") };
}

/** In a directory of its own, for the files a command looks for or writes where it runs. */
async function inDir<T>(name: string, work: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  mkdirSync(file(name), { recursive: true });
  process.chdir(file(name));
  try {
    return await work();
  } finally {
    process.chdir(before);
  }
}

async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await sleep(10);
  expect(done()).toBe(true);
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
    expect(r.out).toContain("60 tasks, 2 routers or models");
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

  it("keeps the routes it replaces when they are different, and says where", async () => {
    const at = file("kept.json");
    await tejrouter("learn", file("run.json"), "--out", at);
    // The same routes again: nothing would be lost.
    await tejrouter("learn", file("run.json"), "--out", at);
    expect(existsSync(`${at}.bak`)).toBe(false);

    const edited = { ...JSON.parse(readFileSync(at, "utf8")), default: { to: "openrouter=small", fallbacks: [] } };
    writeFileSync(at, JSON.stringify(edited));
    expect((await tejrouter("learn", file("run.json"), "--out", at)).out).toContain(`Routes replaced in ${at}. The ones that were there are now in ${at}.bak.`);
    expect(JSON.parse(readFileSync(`${at}.bak`, "utf8"))).toEqual(edited);
    expect(parseRoutes(readFileSync(at, "utf8")).default.to).toBe("openrouter=large");

    const json = await tejrouter("learn", file("run.json"), "--out", at, "--prefer", "accuracy", "--json");
    expect(JSON.parse(json.out)).toMatchObject({ savedTo: at });
    expect(json.err).toContain(`${at}.bak.2`);
    // The first backup may hold work done by hand, so a second one does not take its place.
    expect(JSON.parse(readFileSync(`${at}.bak`, "utf8"))).toEqual(edited);
  });

  it("does not replace a file it did not write", async () => {
    for (const [name, text] of [["hand.json", '{"default": "openrouter=large", "routes": {"support": "openrouter=small"}}'], ["broken.json", '{"default": "openrouter=large",']]) {
      writeFileSync(file(name), text);
      const r = await tejrouter("learn", file("run.json"), "--out", file(name));
      expect(r).toMatchObject({ code: 2, out: "", err: expect.stringContaining("--out") });
      expect(readFileSync(file(name), "utf8")).toBe(text);
      expect(existsSync(file(`${name}.bak`))).toBe(false);
    }
  });

  it("reads its own file with a byte order mark, and says when one is not valid JSON", async () => {
    const at = file("bom.json");
    await tejrouter("learn", file("run.json"), "--out", at);
    writeFileSync(at, `\uFEFF${readFileSync(at, "utf8")}`);
    expect((await tejrouter("learn", file("run.json"), "--out", at)).out).toContain(`Routes replaced in ${at}`);
    writeFileSync(at, readFileSync(at, "utf8").replace("{", "{,"));
    expect(await tejrouter("learn", file("run.json"), "--out", at)).toMatchObject({ code: 2, err: expect.stringMatching(/bom\.json is not valid JSON, so it was left as it is\./) });
  });

  it("makes the directory of --out, and explains a file it cannot write", async () => {
    expect((await tejrouter("learn", file("run.json"), "--out", file("new/dir/routes.json"))).code).toBe(0);
    expect(existsSync(file("new/dir/routes.json"))).toBe(true);
    expect(await tejrouter("learn", file("run.json"), "--out", path.join(file("run.json"), "routes.json"))).toMatchObject({ code: 2, err: expect.stringContaining("Could not write") });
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

  it("says that the kind has to be named when the routes have no classifier", async () => {
    writeFileSync(file("named.json"), '{"default": "openrouter=large", "routes": {"support": "openrouter=small", "sql": "openrouter=large"}}');
    const named = await tejrouter("route", "refund please", "--routes", file("named.json"));
    expect(named.out).toContain("These routes have no classifier, so the kind is only known when your app names it, such as tejrouter/support. This goes to the default: openrouter=large.");
    writeFileSync(file("one.json"), '{"default": "openrouter=large"}');
    expect((await tejrouter("route", "refund please", "--routes", file("one.json"))).out).toContain("These routes do not split by kind of task, so it goes to the default: openrouter=large.");
  });

  it("shows where serve would send a prompt from here, not a router without a key", async () => {
    writeFileSync(file("partly.json"), '{"default": {"to": "martian=x", "fallbacks": ["openrouter=large"]}}');
    const r = await tejrouter("route", "hi", "--routes", file("partly.json"));
    expect(r.out).toContain("so it goes to the default: openrouter=large.");
    expect(r.err).toContain("martian=x needs MARTIAN_API_KEY in .env.local");

    writeFileSync(file("none.json"), '{"default": "martian=x"}');
    const none = await tejrouter("route", "hi", "--routes", file("none.json"), "--json");
    expect(none).toMatchObject({ code: 0, err: expect.stringContaining("as written") });
    expect(JSON.parse(none.out)).toMatchObject({ to: "martian=x" });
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
    expect(r.out).toMatch(/Router or model\s+Replies/);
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

  it("compares with nothing when the routes file here cannot be read", async () => {
    await inDir("broken", async () => {
      writeFileSync("tejrouter.routes.json", '{"default": openrouter}');
      const r = await tejrouter("usage");
      expect(r).toMatchObject({ code: 0, out: expect.stringContaining("4 requests in the last 30 days") });
      expect(r.err).toMatch(/tejrouter\.routes\.json is not valid JSON/);
      expect(r.err.split("\n")).toHaveLength(1);
      expect((await tejrouter("usage", "--reference", "openrouter=openai/gpt-4o")).err).toBe("");
    });
  });

  it("prints what it collected as one JSON object", async () => {
    const r = await tejrouter("collect", "--out", file("json/traffic.jsonl"), "--json");
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(r.out)).toEqual({
      savedTo: file("json/traffic.jsonl"),
      tasks: 3,
      kinds: expect.arrayContaining([{ kind: "support", tasks: 1 }, { kind: "sql", tasks: 1 }, { kind: "unsorted", tasks: 1 }]),
      skipped: [{ reason: "the request failed or was cancelled", count: 1 }],
      reference: null,
    });
    const asked = await tejrouter("collect", "--out", file("json/asked.jsonl"), "--reference", "openrouter=large", "--json");
    expect(asked.err).toContain("Asking openrouter=large");
    expect(JSON.parse(asked.out).reference).toEqual({ target: "openrouter=large", agreed: 3, withoutAnswer: 0, failed: 0, spentUsd: expect.closeTo(0.06, 9), stopped: null });
    const none = await tejrouter("collect", "--out", file("json/none.jsonl"), "--days", "0", "--json");
    expect(none).toMatchObject({ code: 1, err: expect.stringContaining("No requests") });
    expect(JSON.parse(none.out)).toMatchObject({ savedTo: null, tasks: 0 });
  });

  it("rejects arguments and options the command would ignore", async () => {
    expect(await tejrouter("serve", "my-routes.json")).toMatchObject({ code: 2, err: expect.stringContaining("--routes my-routes.json") });
    expect(await tejrouter("serve", "--json")).toMatchObject({ code: 2, err: expect.stringContaining("--json") });
    expect(await tejrouter("usage", "7")).toMatchObject({ code: 2, err: expect.stringContaining('usage takes no arguments, got "7"') });
    expect(await tejrouter("collect", "tasks.jsonl")).toMatchObject({ code: 2, err: expect.stringContaining("--out") });
  });

  it("lets a reference model write the expected answers", async () => {
    const r = await tejrouter("collect", "--out", file("checked.jsonl"), "--reference", "openrouter=large");
    expect(r.out).toContain("openrouter=large gave the same answer your app got on 3 of 3 (cost $0.0600).");
    expect(readFileSync(file("checked.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(await tejrouter("collect", "--out", file("y.jsonl"), "--reference", "martian=x")).toMatchObject({ code: 2, err: expect.stringContaining("needs MARTIAN_API_KEY in .env.local") });
    const capped = await tejrouter("collect", "--out", file("capped.jsonl"), "--reference", "openrouter=large", "--max-spend", "0");
    expect(capped).toMatchObject({ code: 1, out: expect.stringContaining("Stopped at the --max-spend limit") });
  });

  it("does not pay a reference model for answers it cannot save", async () => {
    const before = good.seen.length;
    const r = await tejrouter("collect", "--out", path.join(file("run.json"), "x.jsonl"), "--reference", "openrouter=large");
    expect(r).toMatchObject({ code: 2, out: "", err: expect.stringContaining("Could not write") });
    expect(good.seen).toHaveLength(before);
    expect((await tejrouter("collect", "--out", file("made/for/it.jsonl"), "--reference", "openrouter=large")).code).toBe(0);
    // Trying the path leaves nothing behind that would look like a tasks file.
    await tejrouter("collect", "--out", file("made/nothing.jsonl"), "--reference", "openrouter=large", "--max-spend", "0");
    expect(existsSync(file("made/nothing.jsonl"))).toBe(false);
  });

  it("tells opposite labels apart in the answers of a reference model", async () => {
    // The app only ever got "not spam" from the log; the reference is the one that says "spam".
    const router = await startUpstream((res, body) => {
      const text = JSON.stringify(body.messages);
      sendJson(res, 200, completion(body.model === "app" ? "not spam" : text.includes("prize") ? "spam" : "ham"));
    });
    process.env.OPENROUTER_BASE_URL = router.url;
    process.env.TEJROUTER_TRAFFIC_DIR = file("mail");
    try {
      const s = await startServer({ routers: "openrouter=app", port: "0", record: true });
      for (const mail of ["You won a prize", "Lunch at noon?"]) await (await ask(s.url, `Spam or not: ${mail}`)).text();
      await s.close();
      expect((await tejrouter("collect", "--out", file("mail.jsonl"), "--reference", "openrouter=strong")).code).toBe(0);
      const tasks = parseTasksFile(readFileSync(file("mail.jsonl"), "utf8")).tasks;
      const spam = tasks.find((t) => t.expected === "spam")!;
      expect([grade(spam, "spam").score, grade(spam, "not spam").score]).toEqual([1, 0]);
    } finally {
      process.env.OPENROUTER_BASE_URL = good.url;
      process.env.TEJROUTER_TRAFFIC_DIR = file("traffic");
      await router.close();
    }
  });

  it("does not mark the app's model wrong for wording a label its own way", async () => {
    const level = (body: unknown) => (/urgent/.test(JSON.stringify(body)) ? "High" : "Low");
    const router = await startUpstream((res, body) => sendJson(res, 200, completion(body.model === "app" ? `${level(body.messages)} priority` : level(body.messages))));
    process.env.OPENROUTER_BASE_URL = router.url;
    process.env.TEJROUTER_TRAFFIC_DIR = file("tickets");
    try {
      const s = await startServer({ routers: "openrouter=app", port: "0", record: true });
      for (let i = 0; i < 8; i++) await (await ask(s.url, `How high is the priority? Ticket ${i}${i % 2 ? ", urgent" : ""}`)).text();
      await s.close();
      expect((await tejrouter("collect", "--out", file("tickets.jsonl"), "--reference", "openrouter=strong")).code).toBe(0);
      const tasks = parseTasksFile(readFileSync(file("tickets.jsonl"), "utf8")).tasks;
      expect(tasks).toHaveLength(8);
      for (const t of tasks) expect([t.expected, grade(t, `${t.expected} priority`).score]).toEqual([t.expected, 1]);
    } finally {
      process.env.OPENROUTER_BASE_URL = good.url;
      process.env.TEJROUTER_TRAFFIC_DIR = file("traffic");
      await router.close();
    }
  });

  /** Records what the app was told for each prompt, then has a reference model answer the same prompts. */
  async function askReference(name: string, prompts: string[], reply: (model: string, prompt: string) => string | [number, object]) {
    const router = await startUpstream((res, body) => {
      const r = reply(body.model as string, (body.messages as { content: string }[])[0].content);
      if (typeof r === "string") sendJson(res, 200, completion(r));
      else sendJson(res, ...r);
    });
    process.env.OPENROUTER_BASE_URL = router.url;
    process.env.TEJROUTER_TRAFFIC_DIR = file(name);
    try {
      const s = await startServer({ routers: "openrouter=app", port: "0", record: true });
      for (const p of prompts) await (await ask(s.url, p)).text();
      await s.close();
      const r = await tejrouter("collect", "--out", file(`${name}.jsonl`), "--reference", "openrouter=strong");
      return { ...r, tasks: existsSync(file(`${name}.jsonl`)) ? parseTasksFile(readFileSync(file(`${name}.jsonl`), "utf8")).tasks : [] };
    } finally {
      process.env.OPENROUTER_BASE_URL = good.url;
      process.env.TEJROUTER_TRAFFIC_DIR = file("traffic");
      await router.close();
    }
  }
  const eight = (question: (i: number) => string) => Array.from({ length: 8 }, (_, i) => question(i));

  it("takes the app's shorter wording when the reference model means the same", async () => {
    const level = (prompt: string) => (/urgent/.test(prompt) ? "High" : "Low");
    const labels = await askReference("wordy", eight((i) => `How high is the priority? Ticket ${i}${i % 2 ? ", urgent" : ""}`), (model, p) => (model === "app" ? level(p) : `${level(p)} priority`));
    expect(labels.out).toContain("gave the same answer your app got on 8 of 8");
    for (const t of labels.tasks) expect([t.expected, grade(t, String(t.expected)).score, grade(t, `${t.expected} priority`).score]).toEqual([expect.stringMatching(/^(High|Low)$/), 1, 1]);

    const days = await askReference("days", eight((i) => `How many days are in ${i + 2} weeks?`), (model, p) => `${7 * Number(/\d+/.exec(p)![0])}${model === "app" ? "" : " days"}`);
    expect(days.out).toContain("gave the same answer your app got on 8 of 8");
    for (const t of days.tasks) expect([t.expected, grade(t, String(t.expected)).score, grade(t, `${t.expected} days`).score]).toEqual([expect.stringMatching(/^\d+$/), 1, 1]);
  });

  it("keeps the reference model's own label when it uses the shorter one for something else", async () => {
    const r = await askReference("levels", eight((i) => `What is the risk of case ${i}?`), (model, p) => (model === "app" || !/[15]\?/.test(p) ? "High" : "Very high"));
    expect(r.tasks.filter((t) => t.expected === "Very high")).toHaveLength(2);
  });

  it("does not count the opposite answer as the same one", async () => {
    const r = await askReference("contradicted", eight((i) => `Is email ${i} spam or not spam?`), (model, p) => (model === "app" || /[0246] /.test(p) ? "spam" : "not spam"));
    expect(r.out).toContain("gave the same answer your app got on 4 of 8");
  });

  it("asks a reference model again when it is rate limited, and says when a call failed", async () => {
    let calls = 0;
    const r = await askReference("limited", ["Question 1", "Question 2"], (model, p) => {
      if (model === "app") return "42";
      if (p.endsWith("2")) return [401, { error: { message: "no access" } }];
      return ++calls === 1 ? [429, { error: { message: "slow down" } }] : "42";
    });
    expect(calls).toBe(2);
    expect(r.out).toContain("Wrote 1 task ");
    expect(r.out).toContain("1 left out: the call to openrouter=strong failed.");
    expect(r.out).not.toContain("no answer that can be checked");
  });

  it("keeps the answers already paid for on Ctrl-C", async () => {
    let calls = 0;
    const slow = await startUpstream(async (res) => {
      calls++;
      await sleep(150);
      sendJson(res, 200, completion("42", { usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.02 } }));
    });
    process.env.TEJROUTER_TRAFFIC_DIR = file("many");
    try {
      const s = await startServer({ routers: "openrouter=large", port: "0", record: true });
      for (let i = 0; i < 9; i++) await (await ask(s.url, `Question ${i}`)).text();
      await s.close();
      process.env.OPENROUTER_BASE_URL = slow.url;
      const r = start("collect", "--out", file("stopped.jsonl"), "--reference", "openrouter=large");
      await until(() => calls >= 4);
      process.emit("SIGINT");
      expect(await r.code).toBe(130);
      expect(calls).toBe(4);
      expect(r.err.join("\n")).toContain("Press Ctrl-C again to quit now");
      expect(r.out.join("\n")).toContain("Wrote 4 tasks");
      expect(r.out.join("\n")).toContain("Stopped by Ctrl-C after 4 of 9 prompts.");
      expect(readFileSync(file("stopped.jsonl"), "utf8").trim().split("\n")).toHaveLength(4);
    } finally {
      process.env.OPENROUTER_BASE_URL = good.url;
      process.env.TEJROUTER_TRAFFIC_DIR = file("traffic");
      await slow.close();
    }
  });

  it("says what it follows, and keeps serving when nobody reads its output any more", async () => {
    const s = start("serve", "--routes", file("routes.json"), "--port", "0");
    await until(() => s.out.length > 0);
    expect(s.out[0]).toMatch(/Learned from the run ".*tasks\.jsonl" for the lowest cost\./);
    const url = /http:\/\/[\d.]+:\d+/.exec(s.out[0])![0];
    process.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    process.stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect((await ask(url, `${KINDS.support}, case one`)).status).toBe(200);
    expect(() => process.stdout.emit("error", new Error("something else"))).toThrow("something else");
    process.emit("SIGINT");
    expect(await s.code).toBe(0);
  });

  it("refuses a --timeout that Node would cut short", async () => {
    await expect(startServer({ routers: "openrouter=large", port: "0", timeout: "301" })).rejects.toThrow(/--timeout must be at most 300.*300 seconds without data/);
    await (await startServer({ routers: "openrouter=large", port: "0", timeout: "300" })).close();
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
    await expect(startServer({ routers: "openrouter=large", host: "127.0.0.1:4141", port: "0" })).rejects.toThrow(/^Could not listen on 127\.0\.0\.1:4141:0 \(\w+\)\.$/);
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

  it("leaves out routers that have no key", () => {
    const evidence = { tasks: 30, accuracy: 0.9, costUsd: 0.001, latencyMs: 500 };
    const file = parseRoutes(JSON.stringify({ default: { to: "martian=x", fallbacks: ["openrouter=large"], evidence }, routes: { code: "martian=x", sql: { to: "openrouter=small", evidence } } }));
    const { routes, problems, toDefault } = usableRoutes(file);
    expect(routes.default).toEqual({ to: "openrouter=large", fallbacks: [] });
    // What was measured on all tasks says nothing about code alone, so it is not copied.
    expect(usableRoutes({ ...file, default: { to: "openrouter=large", fallbacks: [], evidence } }).routes.routes.code).toEqual({ to: "openrouter=large", fallbacks: [] });
    expect(routes.routes).toEqual({ code: routes.default, sql: { to: "openrouter=small", fallbacks: [], evidence } });
    expect(toDefault).toEqual(["code"]);
    expect(problems).toEqual(["martian=x needs MARTIAN_API_KEY in .env.local"]);
    expect(() => usableRoutes(parseRoutes('{"default": "martian=x"}'))).toThrow(/No router or model of the default route can be called/);
  });

  it("sends a kind to the default route when none of its own routers has a key", async () => {
    writeFileSync(file("support.json"), '{"default": "openrouter=large", "routes": {"support": "martian=x"}}');
    const s = start("serve", "--routes", file("support.json"), "--port", "0");
    await until(() => s.out.length > 0);
    try {
      expect(s.err.join("\n")).toContain("support goes to the default route");
      const r = await ask(/http:\/\/[\d.]+:\d+/.exec(s.out[0])![0], "hi", "tejrouter/support");
      expect([r.status, r.headers.get("x-tejrouter-target")]).toEqual([200, "openrouter=large"]);
    } finally {
      process.emit("SIGINT");
      await s.code;
    }
  });
});
