import { describe, expect, it } from "vitest";
import { normalizeArms } from "@/lib/bench/arms";
import { parseTasksFile } from "@/lib/bench/custom";
import { runBench } from "@/lib/bench/runner";
import { SUITES } from "@/lib/bench/suites";
import type { BenchRun, BenchRunConfig, BenchSample } from "@/lib/bench/types";
import { mean, mulberry32, shuffleInPlace } from "@/lib/stats";
import { classify } from "./classify";
import { learnRoutes, LearnError } from "./learn";
import { parseRoutes, routeFor } from "./routes-file";
import { kindOf, promptText } from "./text";
import type { RoutesFile } from "./types";

const WORDS: Record<string, string> = {
  support: "customer wants a refund for the broken order, reply politely",
  sql: "write a select query that joins the tables and groups by month",
  writing: "draft a short post in a friendly tone for our newsletter",
};
const NOUNS = ["lamp", "chair", "phone", "boots", "tent", "kettle", "piano", "clock", "scarf", "drill", "canoe"];

interface FakeArm {
  target: string;
  /** Chance of a right answer on a kind. */
  p: (kind: string) => number;
  costUsd?: number | null;
  latencyMs?: number;
}

/** A saved run on your own tasks whose true accuracies are known. */
function fakeRun(arms: FakeArm[], { n = 90, seed = 1, reps = 1, kinds = Object.keys(WORDS), over = {} as Partial<BenchRun> } = {}): BenchRun {
  const random = mulberry32(seed * 7919);
  const full = normalizeArms(
    arms.map((a) => {
      const [providerId, model] = a.target.split("=");
      return { providerId, model };
    }),
  );
  const tasks = Array.from({ length: n }, (_, i) => {
    const category = kinds[i % kinds.length];
    return { id: `custom/${i}`, suiteId: "custom", category, difficulty: 0.5, prompt: `${WORDS[category] ?? `about ${category}`}: ${NOUNS[i % 11]} ${NOUNS[(i * 3 + 1) % 11]} ${i}` };
  });
  const samples = tasks.flatMap((t) =>
    arms.flatMap((a, k) =>
      Array.from({ length: reps }, (_, rep) => {
        const right = random() < a.p(t.category);
        return {
          runId: "run-1",
          taskId: t.id,
          suiteId: t.suiteId,
          category: t.category,
          difficulty: t.difficulty,
          armId: full[k].id,
          providerId: full[k].providerId,
          rep,
          result: { ok: true, costUsd: a.costUsd === undefined ? 0.001 : a.costUsd, latencyMs: a.latencyMs ?? 1000 },
          grade: { score: right ? 1 : 0, correct: right, extracted: null, detail: "" },
        } as BenchSample;
      }),
    ),
  );
  return { id: "run-1", name: "my prompts", createdAt: 0, finishedAt: 1, config: { suiteIds: ["custom"], arms: full, repetitions: reps, concurrency: 1, seed }, arms: full, tasks, samples, ...over };
}

const on = (kinds: string[], high: number, low: number) => (kind: string) => (kinds.includes(kind) ? high : low);
/** The cheap model is as good as the big one on two of three kinds. */
const CHEAP_ON_TWO: FakeArm[] = [
  { target: "openrouter=small", p: on(["support", "writing"], 1, 0.4), costUsd: 0.0001, latencyMs: 300 },
  { target: "requesty=big", p: () => 0.97, costUsd: 0.002, latencyMs: 1500 },
];
const withoutDate = ({ routes, report }: ReturnType<typeof learnRoutes>) => ({ routes: { ...routes, createdAt: "" }, report });

describe("learnRoutes", () => {
  it("sends each kind to the cheapest target that is as accurate there", () => {
    const { routes, report } = learnRoutes(fakeRun(CHEAP_ON_TWO));
    expect(report.strategy).toBe("by-kind");
    expect(Object.fromEntries(Object.entries(routes.routes).map(([k, r]) => [k, r.to]))).toEqual({ support: "openrouter=small", sql: "requesty=big", writing: "openrouter=small" });
    expect(routes.default).toMatchObject({ to: "requesty=big", fallbacks: ["openrouter=small"] });
    expect(routes.routes.sql.evidence).toMatchObject({ tasks: 30, costUsd: 0.002, latencyMs: 1500 });
    expect(routes.learned).toMatchObject({ runId: "run-1", tasks: 90, prefer: "cost", maxLoss: 0.02, strategy: "by-kind", best: { to: "requesty=big" } });
    expect(classify(routes.classifier!, "Customer wants a refund for the broken bike, reply politely").kind).toBe("support");
    expect(report.recognised!.share).toBeGreaterThan(0.8);
    expect(report.notes.join(" ")).toMatch(/expect a little less than these numbers, and check it on prompts from a new run/);
    expect(report.verdict[0]).toMatch(/^Routing by kind of task got \d+\.\d% right at \$0\.000\d+ per answer on prompts it had not seen\.$/);
    expect(report.verdict[1]).toMatch(/^Always using Requesty · big gets \d+\.\d% at \$0\.002, so the routes cost \d+% less (for about the same accuracy|and are \d\.\d points (more|less) accurate)\.$/);
  });

  it("uses a cheap model where it is as good, however bad it is elsewhere", () => {
    // Its overall accuracy is only 50%, which must not count against it on the kind it gets right.
    const { routes, report } = learnRoutes(
      fakeRun(
        [
          { target: "openrouter=small", p: on(["support"], 1, 0), costUsd: 0.0001 },
          { target: "openrouter=large", p: () => 1, costUsd: 0.002 },
        ],
        { n: 40, kinds: ["support", "sql"] },
      ),
    );
    expect(report.strategy).toBe("by-kind");
    expect([routes.routes.support.to, routes.routes.sql.to]).toEqual(["openrouter=small", "openrouter=large"]);
  });

  it("writes a file that parseRoutes reads back unchanged", () => {
    const { routes } = learnRoutes(fakeRun(CHEAP_ON_TWO));
    expect(parseRoutes(JSON.stringify(routes, null, 2))).toEqual(routes);
  });

  it("gives the same answer twice", () => {
    const run = fakeRun(CHEAP_ON_TWO);
    expect(withoutDate(learnRoutes(run))).toEqual(withoutDate(learnRoutes(structuredClone(run))));
  });

  it("does what prefer says", () => {
    const arms: FakeArm[] = [
      { target: "openrouter=cheap", p: () => 1, costUsd: 0.0001, latencyMs: 2000 },
      { target: "openrouter=fast", p: () => 1, costUsd: 0.003, latencyMs: 200 },
      { target: "openrouter=slow", p: () => 1, costUsd: 0.002, latencyMs: 3000 },
      { target: "openrouter=wrong", p: () => 0.5, costUsd: 0.00001, latencyMs: 50 },
    ];
    const to = (prefer: "cost" | "speed" | "accuracy", list = arms) => learnRoutes(fakeRun(list), { prefer }).routes.default.to;
    expect(to("cost")).toBe("openrouter=cheap");
    expect(to("speed")).toBe("openrouter=fast");
    expect(to("accuracy")).toBe("openrouter=cheap");
    expect(to("accuracy", [...arms.slice(1), { target: "openrouter=best", p: () => 1, costUsd: 1 }])).toBe("openrouter=slow");
  });

  it("only gives up as much accuracy as maxLoss allows", () => {
    // Right on 81 and 90 of 90 tasks: 10 points apart.
    const run = fakeRun([
      { target: "openrouter=small", p: () => 1, costUsd: 0.0001 },
      { target: "requesty=big", p: () => 1, costUsd: 0.002 },
    ]);
    for (const s of run.samples.filter((x) => x.providerId === "openrouter").slice(0, 9)) s.grade = { ...s.grade, score: 0, correct: false };
    expect(learnRoutes(run, { maxLoss: 0.09 }).report.singles.map((s) => s.to)).toEqual(["requesty=big", "openrouter=small"]);
    expect(learnRoutes(run, { maxLoss: 0.09 }).routes.default.to).toBe("requesty=big");
    const { routes, report } = learnRoutes(run, { maxLoss: 0.1 });
    expect(routes.default.to).toBe("openrouter=small");
    expect(report.verdict[1]).toBe("Requesty · big is 10.0 points more accurate but costs 20× as much.");
    expect(() => learnRoutes(run, { maxLoss: -1 })).toThrow(LearnError);
    expect(() => learnRoutes(run, { maxLoss: NaN })).toThrow(LearnError);
  });

  it("says to use one model when it is the best at everything", () => {
    const { routes, report } = learnRoutes(
      fakeRun([
        { target: "openrouter=good", p: () => 0.95, costUsd: 0.0001 },
        { target: "requesty=meh", p: () => 0.6, costUsd: 0.002 },
      ]),
    );
    expect(report.strategy).toBe("single");
    expect(routes).toMatchObject({ default: { to: "openrouter=good" }, routes: {}, learned: { strategy: "single" } });
    expect(routes.classifier).toBeUndefined();
    expect(routes.learned!.heldOut).toEqual({ accuracy: Number(report.singles[0].accuracy.toFixed(4)), costUsd: 0.0001, latencyMs: 1000 });
    expect(report.verdict).toEqual([
      expect.stringMatching(/^Use OpenRouter · good for everything: 9\d\.\d% right at \$0\.0001 per answer\.$/),
      "It is also the right choice for each kind of task on its own, so there is nothing to gain from routing by kind.",
    ]);
    // The kinds are still there to look at.
    expect(report.kinds).toHaveLength(3);
  });

  it("does not warn about a split it did not make", () => {
    const { report } = learnRoutes(fakeRun(CHEAP_ON_TWO.slice().reverse().map((a) => ({ ...a, p: () => 0.9 }))));
    expect(report.strategy).toBe("single");
    expect(report.notes.join(" ")).not.toMatch(/expect a little less/);
  });

  it("claims no gain in accuracy when the kinds have nothing to do with who is right", () => {
    const equal: FakeArm[] = ["openrouter=a", "requesty=b", "martian=c"].map((target) => ({ target, p: () => 0.75 }));
    const claims = Array.from({ length: 20 }, (_, i) => learnRoutes(fakeRun(equal, { seed: i + 1 }), { prefer: "accuracy" }).report.strategy).filter((s) => s === "by-kind");
    expect(claims.length).toBeLessThanOrEqual(1);
  });

  it("names a real gain in accuracy, and stays careful on few tasks", () => {
    const specialists: FakeArm[] = [
      { target: "openrouter=a", p: on(["support"], 0.98, 0.5) },
      { target: "requesty=b", p: on(["sql"], 0.98, 0.5) },
      { target: "martian=c", p: on(["writing"], 0.98, 0.5) },
    ];
    const { report } = learnRoutes(fakeRun(specialists, { n: 120 }), { prefer: "accuracy" });
    expect(report.strategy).toBe("by-kind");
    expect(report.difference!.lo).toBeGreaterThan(0);
    expect(report.verdict[1]).toMatch(/so the routes cost about the same and are \d+\.\d points more accurate\.$/);
    expect(report.verdict[2]).toMatch(/^Measured on 120 tasks, so the accuracy of the routes is likely between \d+\.\d and \d+\.\d points higher than that of /);
    expect(learnRoutes(fakeRun(specialists, { n: 12 })).report.notes.join(" ")).toMatch(/12 tasks is not many/);
  });

  it("puts another router first among the fallbacks", () => {
    const { routes } = learnRoutes(
      fakeRun([
        { target: "openrouter=a", p: () => 1, costUsd: 0.0001 },
        { target: "openrouter=b", p: () => 0.95, costUsd: 0.001 },
        { target: "openrouter=c", p: () => 0.9, costUsd: 0.001 },
        { target: "requesty=d", p: () => 0.6, costUsd: 0.001 },
      ]),
    );
    expect(routes.default).toMatchObject({ to: "openrouter=a", fallbacks: ["requesty=d", "openrouter=b"] });
  });

  it("gives a kind with fewer than 4 tasks no route, and says so", () => {
    const run = fakeRun(CHEAP_ON_TWO, { n: 93 });
    for (const t of run.tasks.slice(0, 3)) Object.assign(t, { category: "rare", prompt: "something else entirely" });
    const { routes, report } = learnRoutes(run);
    expect(report.strategy).toBe("by-kind");
    expect(routeFor(routes, "rare")).toBeNull();
    expect(report.kinds.find((k) => k.kind === "rare")).toMatchObject({ tasks: 3, routed: false, to: routes.default.to });
    expect(report.notes).toContain("rare has fewer than 4 tasks, so its prompts go to the default route.");
  });

  it("asks for categories when every task is the same kind", () => {
    const { routes, report } = learnRoutes(fakeRun(CHEAP_ON_TWO, { kinds: ["custom"] }));
    expect(routes.routes).toEqual({});
    expect(report).toMatchObject({ strategy: "single", byKind: null, recognised: null, difference: null });
    expect(report.verdict).toHaveLength(1);
    expect(report.notes.join(" ")).toMatch(/Give your tasks a "category"/);
  });

  it("handles kinds named like object internals, with spaces and in other scripts", () => {
    const names = ["__proto__", "constructor", "Größe & Maß 測試"];
    const arms = CHEAP_ON_TWO.map((a, i) => ({ ...a, p: i ? a.p : on([names[0], names[2]], 1, 0.4) }));
    const { routes, report } = learnRoutes(fakeRun(arms, { kinds: names }));
    expect(report.strategy).toBe("by-kind");
    const back = parseRoutes(JSON.stringify(routes));
    expect(back).toEqual(routes);
    expect(routeFor(back, "__proto__")?.to).toBe("openrouter=small");
    expect(routeFor(back, "constructor")?.to).toBe("requesty=big");
    expect(routeFor(back, "toString")).toBeNull();
  });
});

describe("learnRoutes and what a run can be missing", () => {
  const two = (over: Partial<FakeArm>[] = [{}, {}]): FakeArm[] => [
    { target: "openrouter=a", p: () => 0.9, costUsd: 0.001, ...over[0] },
    { target: "requesty=b", p: () => 0.9, costUsd: 0.002, ...over[1] },
  ];

  it("treats an unknown cost as the most expensive, and never averages it away", () => {
    const { routes, report } = learnRoutes(fakeRun(two([{ costUsd: null }, {}])));
    expect(routes.default.to).toBe("requesty=b");
    expect(report.notes).toContain("The cost of OpenRouter · a is not known, so it counts as the most expensive.");

    const none = learnRoutes(fakeRun(two([{ costUsd: null }, { costUsd: null }])));
    expect(none.report.singles.every((s) => s.costUsd === null)).toBe(true);
    expect(none.report.byKind?.costUsd ?? null).toBeNull();
    expect(none.report.verdict.join(" ")).not.toMatch(/\$|NaN|null|undefined/);
    expect(none.report.notes).toContain("No target reported a cost, so these routes go by accuracy alone.");

    // The routes use the target without a price for one kind, so what they cost is unknown too.
    const mixed = learnRoutes(fakeRun([{ ...CHEAP_ON_TWO[0], costUsd: 0.0001 }, { ...CHEAP_ON_TWO[1], costUsd: null }]));
    expect(mixed.report.byKind!.costUsd).toBeNull();
  });

  it("leaves out a target that never answered", () => {
    const run = fakeRun([...two(), { target: "martian=dead", p: () => 1 }]);
    for (const s of run.samples) if (s.providerId === "martian") Object.assign(s.result, { ok: false, costUsd: null });
    const { routes, report } = learnRoutes(run);
    expect(JSON.stringify(routes)).not.toMatch(/martian/);
    expect(report.notes).toContain("Martian · dead never answered in this run, so it is left out.");
  });

  it("counts a failed call as wrong, but not towards the time", () => {
    const run = fakeRun([
      { target: "openrouter=flaky", p: () => 1, latencyMs: 100 },
      { target: "requesty=b", p: () => 1 },
    ]);
    run.samples.filter((s) => s.providerId === "openrouter").forEach((s, i) => i % 2 && Object.assign(s.result, { ok: false, latencyMs: 90_000 }));
    expect(learnRoutes(run).report.singles).toEqual([expect.objectContaining({ to: "requesty=b", accuracy: 1 }), expect.objectContaining({ to: "openrouter=flaky", accuracy: 0.5, latencyMs: 100 })]);
  });

  it("averages repetitions within a task", () => {
    const run = fakeRun(two(), { n: 30, reps: 3 });
    const per = new Map<string, number[]>();
    for (const s of run.samples) if (s.providerId === "openrouter") per.set(s.taskId, [...(per.get(s.taskId) ?? []), s.grade.score]);
    const expected = mean([...per.values()].map((x) => mean(x)));
    expect(learnRoutes(run).report.singles.find((s) => s.to === "openrouter=a")!.accuracy).toBeCloseTo(expected, 10);
  });

  it("learns from the tasks every target was sent when a run was stopped early", () => {
    const run = fakeRun(two(), { n: 60 });
    const kept = new Set(run.tasks.slice(0, 40).map((t) => t.id));
    run.samples = run.samples.filter((s) => s.providerId === "openrouter" || kept.has(s.taskId));
    run.aborted = true;
    const { report } = learnRoutes(run);
    expect(report.tasks).toBe(40);
    expect(report.notes).toContain("20 tasks were not sent to every router because the run was stopped early, so they are left out.");

    run.samples = run.samples.filter((s) => s.providerId === "openrouter" || Number(s.taskId.split("/")[1]) < 9);
    expect(() => learnRoutes(run)).toThrow(/at least 10 tasks.*this run has 9.*stopped early/);
  });

  it("explains runs it cannot learn from", () => {
    expect(() => learnRoutes(fakeRun(two().slice(0, 1)))).toThrow(/at least two targets.*only OpenRouter · a answered/);
    expect(() => learnRoutes(fakeRun(two(), { n: 9 }))).toThrow(/at least 10 tasks.*this run has 9/);
    expect(() => learnRoutes(fakeRun(two(), { over: { samples: [] } }))).toThrow(LearnError);
  });

  it("needs the prompts, and takes them from the tasks file for older runs", () => {
    const run = fakeRun(CHEAP_ON_TWO);
    const texts = new Map(run.tasks.map((t) => [t.id, t.prompt!]));
    const expected = withoutDate(learnRoutes(run));
    for (const t of run.tasks) delete t.prompt;
    expect(() => learnRoutes(run)).toThrow(/without the prompts of 90 tasks \(custom\/0, custom\/1 and 88 more\).*--tasks <file>/);
    expect(withoutDate(learnRoutes(run, { texts }))).toEqual(expected);
    // An empty prompt is a prompt.
    run.tasks.forEach((t) => (t.prompt = ""));
    expect(learnRoutes(run).report.strategy).toBe("single");
  });

  it("keeps copies of a prompt on one side of the split", () => {
    // Every prompt appears twice, and nothing but its copy could give its kind away.
    const run = fakeRun(CHEAP_ON_TWO, { n: 60 });
    const random = mulberry32(5);
    const word = () => Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
    const prompts = Array.from({ length: 30 }, () => Array.from({ length: 8 }, word).join(" "));
    run.tasks.forEach((t, i) => (t.prompt = prompts[i % 30]));
    const { recognised } = learnRoutes(run).report;
    expect(recognised!.share * (recognised!.right ?? 0)).toBeLessThan(0.5);
  });

  it("leaves out a router this version does not know, so the file can be read back", () => {
    const run = fakeRun([...two(), { target: "martian=x", p: () => 1, costUsd: 0.00001 }]);
    run.arms.find((a) => a.providerId === "martian")!.providerId = "gone";
    const { routes, report } = learnRoutes(run);
    expect(report.notes.join(" ")).toMatch(/not a router this version of TejRouter knows/);
    expect(() => parseRoutes(JSON.stringify(routes))).not.toThrow();
  });
});

describe("learnRoutes on benchmark runs", () => {
  const practice = (over: Partial<BenchRunConfig> = {}): BenchRunConfig => ({
    suiteIds: SUITES.filter((s) => !s.optional).map((s) => s.id),
    arms: [{ providerId: "sim-greedy", model: "sim/small" }, { providerId: "sim-oracle", model: "sim/large" }, { providerId: "sim-greedy" }, { providerId: "sim-oracle" }],
    repetitions: 1,
    concurrency: 32,
    seed: 1,
    ...over,
  });
  const bench = (config: BenchRunConfig, opts = {}) => runBench(config, () => {}, undefined, opts);

  it("agrees with the report on the run about how accurate each router was", async () => {
    const run = await bench(practice());
    const { report } = learnRoutes(run);
    for (const s of report.singles) {
      const arm = run.arms.find((a) => a.label === s.label)!;
      expect(s.accuracy).toBeCloseTo(mean(run.samples.filter((x) => x.armId === arm.id).map((x) => x.grade.score)), 10);
    }
  });

  it("does not oversell the practice routers, whose models differ by difficulty and not by kind", async () => {
    for (const seed of [1, 2, 3]) {
      const run = await bench(practice({ seed }));
      const { routes, report } = learnRoutes(run, { prefer: "accuracy" });
      expect(report.strategy).toBe("single");
      expect(routes.default.to).toBe("sim-oracle=sim/large");
      expect(learnRoutes(run, { maxLoss: 0.3 }).routes.default.to).toBe("sim-greedy=sim/small");
    }
  });

  it("estimates close to what the routes score on tasks they never saw", () => {
    // Known accuracies on the real prompts of the built-in tasks: learn on two thirds, score on the rest.
    const arms = [
      { providerId: "openrouter", model: "small", costUsd: 0.0001, p: on(["knowledge", "trivial", "extraction", "instruction"], 0.95, 0.5) },
      { providerId: "requesty", model: "big", costUsd: 0.002, p: () => 0.92 },
    ];
    const all = SUITES.filter((s) => !s.optional).flatMap((s) => s.tasks);
    const gaps: number[] = [];
    const costs: number[] = [];
    let split = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const random = mulberry32(seed);
      const tasks = shuffleInPlace(random, all.slice());
      const seen = tasks.slice(0, 166);
      const full = normalizeArms(arms);
      const kindIn = (file: RoutesFile, text: string) => (file.classifier ? classify(file.classifier, text).kind : null);
      const run = fakeRun([], { n: 0, over: { arms: full } });
      run.tasks = seen.map(({ id, suiteId, category, difficulty }) => ({ id, suiteId, category, difficulty }));
      run.samples = seen.flatMap((t) =>
        arms.map((a, i) => {
          const right = random() < a.p(kindOf(t));
          return { taskId: t.id, armId: full[i].id, result: { ok: true, costUsd: a.costUsd, latencyMs: 1 }, grade: { score: right ? 1 : 0, correct: right } } as BenchSample;
        }),
      );
      const { routes, report } = learnRoutes(run);
      const sent = tasks.slice(166).map((t) => {
        const kind = kindIn(routes, promptText(t.messages));
        const { to } = (kind !== null && routeFor(routes, kind)) || routes.default;
        const arm = arms.find((a) => `${a.providerId}=${a.model}` === to)!;
        return { p: arm.p(kindOf(t)), costUsd: arm.costUsd };
      });
      if (report.strategy === "by-kind") split++;
      gaps.push(routes.learned!.heldOut.accuracy - mean(sent.map((s) => s.p)));
      costs.push(routes.learned!.heldOut.costUsd! / mean(sent.map((s) => s.costUsd)));
    }
    // A run can be too small to be sure of the split, so not every one has to make it.
    expect(split).toBeGreaterThanOrEqual(4);
    expect(Math.abs(mean(gaps))).toBeLessThan(0.03);
    expect(Math.max(...gaps.map(Math.abs))).toBeLessThan(0.08);
    expect(mean(costs)).toBeGreaterThan(0.85);
    expect(mean(costs)).toBeLessThan(1.15);
  });

  it("learns from a saved run on your own tasks without the file they came from", async () => {
    const lines = Array.from({ length: 24 }, (_, i) =>
      JSON.stringify(i % 2 ? { system: "Reply politely.", prompt: `Refund order ${i}, the ${NOUNS[i % 11]} is broken`, expected: "yes", category: "support" } : { prompt: `What is ${i} times ${i + 3}?`, expected: i * (i + 3), category: "sums" }),
    );
    const suite = parseTasksFile(lines.join("\n"));
    const run = await bench(practice({ suiteIds: ["custom", "trivial"] }), { suites: [suite] });
    expect(run.tasks.find((t) => t.id === "custom/2")).toEqual({ id: "custom/2", suiteId: "custom", category: "support", difficulty: 0.5, prompt: "Reply politely.\nRefund order 1, the chair is broken" });
    // Built-in prompts can always be looked up, so they are not saved again.
    expect(run.tasks.filter((t) => t.suiteId === "trivial").every((t) => !("prompt" in t))).toBe(true);
    const { report } = learnRoutes(JSON.parse(JSON.stringify(run)));
    expect(report.kinds.map((k) => k.kind)).toEqual(["trivial", "sums", "support"]);
  });

  it("learns from the largest built-in run quickly", async () => {
    const run = await bench(practice());
    const start = performance.now();
    learnRoutes(run);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
