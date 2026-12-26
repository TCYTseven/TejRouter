import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "./main";

const dir = mkdtempSync(path.join(tmpdir(), "tejrouter-main-"));
const file = (name: string) => path.join(dir, name);
const SIMS = ["--routers", "sim-greedy,sim-oracle"];

beforeAll(() => {
  process.env.TEJROUTER_RUNS_DIR = file("runs");
});
afterAll(() => {
  delete process.env.TEJROUTER_RUNS_DIR;
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

/** Run the command and collect what it printed. */
async function tejrouter(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  const code = await main(argv);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("tejrouter", () => {
  it("prints help with no command, and the version", async () => {
    const help = await tejrouter();
    expect(help.code).toBe(0);
    expect(help.out).toContain("tejrouter bench [options]");
    expect((await tejrouter("--version")).out).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("rejects what it does not know with exit code 2", async () => {
    expect(await tejrouter("frobnicate")).toMatchObject({ code: 2, err: expect.stringContaining('Unknown command "frobnicate"') });
    expect(await tejrouter("bench", "--frobnicate")).toMatchObject({ code: 2, err: expect.stringContaining("Unknown option '--frobnicate'") });
    expect(await tejrouter("bench", "--routers", "nope")).toMatchObject({ code: 2, err: expect.stringContaining('Unknown router "nope"') });
    expect(await tejrouter("bench", ...SIMS, "--preset", "huge")).toMatchObject({ code: 2, err: expect.stringContaining('Unknown preset "huge"') });
    expect(await tejrouter("bench", ...SIMS, "--reps", "0")).toMatchObject({ code: 2, err: expect.stringContaining("--reps must be a whole number of at least 1") });
    expect(await tejrouter("bench", ...SIMS, "--tasks", file("missing.jsonl"))).toMatchObject({ code: 2, err: expect.stringContaining("Could not read the tasks file") });
  });

  it("rejects a bad check before running anything", async () => {
    const bad = await tejrouter("bench", ...SIMS, "--fail-under", "abc");
    expect(bad).toMatchObject({ code: 2, err: expect.stringContaining("--fail-under must be a percentage") });
    expect(bad.err).not.toMatch(/calls/);
    expect(await tejrouter("bench", ...SIMS, "--max-drop", "5")).toMatchObject({ code: 2, err: expect.stringContaining("needs --baseline") });
  });

  it("lists the task sets and the routers", async () => {
    expect((await tejrouter("suites")).out).toMatch(/^Id\s+Tasks\s+Hard/);
    expect(JSON.parse((await tejrouter("suites", "--json")).out)).toContainEqual({ id: "math", name: expect.any(String), tasks: expect.any(Number), hard: expect.any(Number), optional: false, description: expect.any(String) });
    const routers = JSON.parse((await tejrouter("routers", "--json")).out) as { id: string; simulated: boolean }[];
    expect(routers.filter((r) => r.simulated).map((r) => r.id)).toEqual(expect.arrayContaining(["sim-greedy", "sim-oracle"]));
  });
});

describe("tejrouter bench", () => {
  const quick = ["bench", ...SIMS, "--suites", "trivial,math", "--max-tasks", "4", "--seed", "5"];

  it("says there is nothing to report before the first run", async () => {
    expect((await tejrouter("runs")).out).toMatch(/No saved runs yet/);
    expect(await tejrouter("report")).toMatchObject({ code: 2, err: expect.stringContaining("There are no saved runs yet") });
  });

  it("shows the plan and sends nothing with --dry-run", async () => {
    const r = await tejrouter(...quick, "--dry-run");
    expect(r.code).toBe(0);
    expect(r.err).toContain("8 tasks × 2 routers = 16 calls (seed 5)");
    expect(r.out).toMatch(/^Practice: Budget vs Practice: Smart, quick/);
    expect(r.out).toMatch(/trivial\s+4\s+0/);
    expect(r.out).toContain("Nothing was sent. Remove --dry-run to make the 16 calls.");
    expect((await tejrouter("runs")).out).toMatch(/No saved runs yet/);
  });

  it("runs, prints the verdict, saves the run and writes the files asked for", async () => {
    const r = await tejrouter(...quick, "--md", file("report.md"), "--out", file("run.json"));
    expect(r.code).toBe(0);
    expect(r.err).toContain("8 tasks × 2 routers = 16 calls (seed 5)");
    expect(r.out).toMatch(/% correct/);
    expect(r.out).toContain("Practice: Budget");
    expect(r.out).toContain("Run saved to");
    expect(readFileSync(file("report.md"), "utf8")).toMatch(/^# Practice: Budget vs Practice: Smart, quick/);
    expect(JSON.parse(readFileSync(file("run.json"), "utf8")).samples).toHaveLength(16);
  });

  it("reports, lists and explains the saved run", async () => {
    const report = JSON.parse((await tejrouter("report", "--json")).out);
    expect(report.calls).toBe(16);
    expect(report.arms).toHaveLength(2);
    const runs = await tejrouter("runs");
    expect(runs.out).toContain(report.runId);
    expect((await tejrouter("report", report.runId)).code).toBe(0);
    expect((await tejrouter("failures")).out).toMatch(/got \d+ of 8 tasks wrong/);
    expect(await tejrouter("report", "no-such-run")).toMatchObject({ code: 2, err: expect.stringContaining('No run "no-such-run"') });
  });

  it("passes against itself as a baseline and reuses the baseline's seed", async () => {
    const r = await tejrouter("bench", ...SIMS, "--suites", "trivial,math", "--max-tasks", "4", "--baseline", file("run.json"));
    expect(r.code).toBe(0);
    expect(r.err).toContain("(seed 5)");
    expect(r.out).toContain("Since the baseline");
    expect(r.out).toContain("Check passed.");
  });

  it("exits 1 when a check fails", async () => {
    const r = await tejrouter("report", file("run.json"), "--fail-under", "101%");
    expect(r.code).toBe(2);
    const strict = await tejrouter("report", file("run.json"), "--fail-under", "100");
    expect(strict.code).toBe(1);
    expect(strict.out).toContain("Check failed.");
    expect((await tejrouter("compare", file("run.json"), file("run.json"))).code).toBe(0);
    expect((await tejrouter("compare", file("run.json"))).code).toBe(2);
  });

  it("reads --max-drop as points, also when it is 1 or less", async () => {
    // One more wrong answer for one router: a drop of 12.5 points on 8 tasks, too few for the test to call it clear.
    const worse = JSON.parse(readFileSync(file("run.json"), "utf8"));
    const flipped = worse.samples.find((s: { grade: { correct: boolean } }) => s.grade.correct);
    flipped.grade = { ...flipped.grade, correct: false, score: 0 };
    writeFileSync(file("worse.json"), JSON.stringify(worse));
    const compare = (drop: string) => tejrouter("compare", file("run.json"), file("worse.json"), "--max-drop", drop);
    expect((await compare("20")).code).toBe(0);
    expect(await compare("5")).toMatchObject({ code: 1, out: expect.stringContaining("more than the allowed 5.0 points") });
    expect(await compare("1")).toMatchObject({ code: 1, out: expect.stringContaining("more than the allowed 1.0 points") });
    expect(await compare("0.5")).toMatchObject({ code: 1, out: expect.stringContaining("more than the allowed 0.5 points") });
    expect((await compare("5%")).code).toBe(1);
    expect(await compare("101")).toMatchObject({ code: 2, err: expect.stringContaining("--max-drop must be a number of points from 0 to 100") });
  });

  it("stops at --max-spend, reports what finished and exits 1", async () => {
    const r = await tejrouter("bench", ...SIMS, "--suites", "math,reasoning", "--concurrency", "1", "--max-spend", "0.000001", "--json");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Stopped at the --max-spend limit of \$0\.000001: \d+ of \d+ calls finished and cost \$/);
    const summary = JSON.parse(r.out);
    expect(summary.aborted).toBe(true);
    expect(summary.calls).toBeLessThan(10);
    // A limit the run never reaches changes nothing.
    expect((await tejrouter(...quick, "--max-spend", "100")).code).toBe(0);
    expect(await tejrouter(...quick, "--max-spend", "lots")).toMatchObject({ code: 2 });
  });

  it("lets calls in flight finish at --max-spend and counts what they cost", async () => {
    // A router that takes 30, 90, 150 and 210 ms for its first four calls and reports one cent for each.
    let calls = 0;
    const reply = [
      { id: "c1", model: "some/model", choices: [{ delta: { content: "Answer: 4" } }] },
      { id: "c1", model: "some/model", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5, cost: 0.01 } },
    ];
    const body = `${reply.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const delay = 30 + 60 * calls++;
      return new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(new Response(body, { headers: { "content-type": "text/event-stream" } })), delay);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("This operation was aborted", "AbortError"));
        });
      });
    });
    Object.assign(process.env, { CUSTOM_ROUTER_API_KEY: "k", CUSTOM_ROUTER_BASE_URL: "https://router.test/v1", CUSTOM_ROUTER_MODEL: "some/model" });
    try {
      const r = await tejrouter("bench", "--routers", "custom", "--suites", "trivial", "--concurrency", "4", "--max-spend", "0.01", "--json");
      expect(r.code).toBe(1);
      // The first call reaches the limit; the three already sent are paid for, so they are kept and counted.
      expect(calls).toBe(4);
      expect(JSON.parse(r.out)).toMatchObject({ calls: 4, aborted: true });
      expect(r.err).toContain("4 of 10 calls finished and cost $0.0400");
    } finally {
      vi.unstubAllGlobals();
      for (const k of ["CUSTOM_ROUTER_API_KEY", "CUSTOM_ROUTER_BASE_URL", "CUSTOM_ROUTER_MODEL"]) delete process.env[k];
    }
  });

  it("runs your own tasks and names the run after the file", async () => {
    writeFileSync(file("mine.jsonl"), '{"prompt": "What is 2+2?", "expected": 4}\n{"prompt": "Capital of France?", "expected": "Paris"}\n');
    const r = await tejrouter("bench", ...SIMS, "--tasks", file("mine.jsonl"), "--json");
    expect(r.code).toBe(0);
    const summary = JSON.parse(r.out);
    expect(summary).toMatchObject({ name: "Practice: Budget vs Practice: Smart on mine.jsonl", tasks: 2, calls: 4 });
    writeFileSync(file("bad.jsonl"), '{"prompt": "no answer"}\n');
    expect(await tejrouter("bench", ...SIMS, "--tasks", file("bad.jsonl"))).toMatchObject({ code: 2, err: expect.stringContaining('line 1: needs an "expected" answer') });
  });

  it("adds the report to the GitHub Actions summary page", async () => {
    writeFileSync(file("summary.md"), "earlier step\n");
    process.env.GITHUB_STEP_SUMMARY = file("summary.md");
    try {
      expect((await tejrouter("report", file("run.json"), "--fail-under", "100")).code).toBe(1);
    } finally {
      delete process.env.GITHUB_STEP_SUMMARY;
    }
    const page = readFileSync(file("summary.md"), "utf8");
    expect(page).toMatch(/^earlier step\n# Practice: Budget vs Practice: Smart, quick/);
    expect(page).toContain("Check failed");
  });

  it("points to learn only when learn can use the run", async () => {
    const hint = "Next: `tejrouter learn` turns this run into routes your app can use.";
    const few = await tejrouter(...quick);
    expect(few.out).not.toContain(hint);
    expect(few.out).toContain("`tejrouter learn` needs at least 10 tasks, and this run has 8.");
    const enough = ["bench", "--suites", "trivial,math", "--max-tasks", "5", "--seed", "5"];
    expect((await tejrouter(...enough, ...SIMS)).out).toContain(hint);
    expect((await tejrouter(...enough, "--routers", "sim-greedy")).out).not.toContain("tejrouter learn");

    // One of the two routers turns every call down, so there is nothing to choose between.
    vi.stubGlobal("fetch", async () => new Response('{"error": {"message": "invalid key"}}', { status: 401, headers: { "content-type": "application/json" } }));
    Object.assign(process.env, { CUSTOM_ROUTER_API_KEY: "k", CUSTOM_ROUTER_BASE_URL: "https://router.test/v1", CUSTOM_ROUTER_MODEL: "some/model" });
    try {
      expect((await tejrouter(...enough, "--routers", "sim-greedy,custom")).out).not.toContain("tejrouter learn");
    } finally {
      vi.unstubAllGlobals();
      for (const k of ["CUSTOM_ROUTER_API_KEY", "CUSTOM_ROUTER_BASE_URL", "CUSTOM_ROUTER_MODEL"]) delete process.env[k];
    }
  });

  it("refuses a file that is not a run", async () => {
    writeFileSync(file("other.json"), '{"hello": 1}');
    expect(await tejrouter("report", file("other.json"))).toMatchObject({ code: 2, err: expect.stringContaining("is not a saved run") });
  });
});
