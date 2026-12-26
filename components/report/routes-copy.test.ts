import { describe, expect, it } from "vitest";
import { normalizeArms } from "@/lib/bench/arms";
import type { BenchRun, BenchSample } from "@/lib/bench/types";
import { learnRoutes, type KindReport, type LearnResult } from "@/lib/routes/learn";
import type { Prefer } from "@/lib/routes/types";
import { bestText, foldKinds, goalRule, holdsPrompts, ownTasksFix, routesFileName, routesVerdict, whyNot } from "./routes-copy";

const kind = (over: Partial<KindReport>): KindReport => ({
  kind: "sql",
  tasks: 20,
  to: "openrouter=small",
  label: "OpenRouter · small",
  routed: true,
  evidence: { tasks: 20, accuracy: 0.9, costUsd: 0.0001, latencyMs: 400 },
  best: { to: "openrouter=big", label: "OpenRouter · big", tasks: 20, accuracy: 0.95, costUsd: 0.0023, latencyMs: 1500 },
  ...over,
});
const result = (strategy: "single" | "by-kind", classifier = strategy === "by-kind") =>
  ({ report: { strategy }, routes: classifier ? { classifier: {} } : {} }) as unknown as LearnResult;

const PROMPTS: Record<string, string> = {
  support: "customer wants a refund for the broken order, reply politely",
  sql: "write a select query that joins the tables and groups by month",
};

/** A run on your own tasks: the big model is always right, the small one only on the kinds it is good at. */
function ownRun({ goodAt = ["support"], tasks = 60, targets = ["openrouter=small", "requesty=big"], prompts = true, over = {} as Partial<BenchRun> } = {}): BenchRun {
  const arms = normalizeArms(targets.map((t) => ({ providerId: t.split("=")[0], model: t.split("=")[1] })));
  const metas = Array.from({ length: tasks }, (_, i) => {
    const category = Object.keys(PROMPTS)[i % 2];
    return { id: `custom/${i}`, suiteId: "custom", category, difficulty: 0.5, ...(prompts ? { prompt: `${PROMPTS[category]} ${i}` } : {}) };
  });
  const samples = metas.flatMap((t) =>
    arms.map((a, k) => {
      const right = k > 0 || goodAt.includes(t.category);
      const result = { ok: true, costUsd: k ? 0.002 : 0.0001, latencyMs: k ? 1500 : 300 };
      return { runId: "run-1", taskId: t.id, suiteId: t.suiteId, category: t.category, difficulty: 0.5, armId: a.id, providerId: a.providerId, rep: 0, result, grade: { score: right ? 1 : 0, correct: right, extracted: null, detail: "" } } as BenchSample;
    }),
  );
  return { id: "run-1", name: "mine", createdAt: 0, finishedAt: 1, config: { suiteIds: ["custom"], arms, repetitions: 1, concurrency: 1, seed: 1 }, arms, tasks: metas, samples, ...over };
}
const learns = (run: BenchRun, texts?: Map<string, string>) => {
  try {
    return Boolean(learnRoutes(run, { texts }));
  } catch {
    return false;
  }
};

describe("routes panel copy", () => {
  it("leads with the winner and its numbers when one is enough", () => {
    const learned = learnRoutes(ownRun({ goodAt: [] }));
    const { lead, detail } = routesVerdict(learned);
    expect(learned.report.strategy).toBe("single");
    expect(lead).toBe("Use Requesty · big for everything: 100.0% right at $0.002 per answer.");
    expect(detail).toBe(learned.report.verdict.slice(1).join(" "));
  });

  it.each<Prefer>(["cost", "speed"])("leads with what splitting by kind gains over the one it replaces (%s)", (prefer) => {
    const learned = learnRoutes(ownRun(), { prefer });
    const { lead, detail } = routesVerdict(learned);
    expect(learned.report.strategy).toBe("by-kind");
    expect(lead).toMatch(/^Split by kind of task\. /);
    expect(lead).toContain("Requesty · big");
    expect(lead).toMatch(/\d+% less/);
    expect(detail).not.toMatch(/% less/);
    // Every sentence of the verdict is in the panel once.
    for (const sentence of learned.report.verdict) expect(`${lead} ${detail}`.split(sentence)).toHaveLength(2);
  });

  it("says what each goal allows, with the limit the routes were learned with", () => {
    expect(goalRule("cost", 0.02)).toBe("Cost picks the cheapest router or model within 2 points of the most accurate one.");
    expect(goalRule("speed", 0.01)).toBe("Speed picks the fastest router or model within 1 point of the most accurate one.");
    expect(goalRule("cost", 0.025)).toMatch(/within 2\.5 points/);
    expect(goalRule("accuracy", 0.02)).toBe("Accuracy picks the most accurate router or model, whatever it costs.");
  });

  it("names the file after the run and the goal, so a second download cannot be taken for the first", () => {
    const name = (id: string, prefer: Prefer) => routesFileName({ report: { runId: id, prefer } } as LearnResult);
    expect(name("run-20261226-012345-i4a5b8", "speed")).toBe("tejrouter.routes.run-20261226-012345-i4a5b8-speed.json");
    expect(new Set([name("a", "cost"), name("a", "speed"), name("b", "cost")]).size).toBe(3);
  });

  it("shows what the most accurate one gets in the unit being compared", () => {
    expect(bestText(kind({}), "cost")).toBe("95% at $0.0023");
    expect(bestText(kind({}), "accuracy")).toBe("95% at $0.0023");
    expect(bestText(kind({}), "speed")).toBe("95% in 1.50 s");
  });

  it("leaves out a cost or time nobody reported instead of printing a dash", () => {
    const best = { ...kind({}).best, costUsd: null, latencyMs: null };
    expect(bestText(kind({ best }), "cost")).toBe("95%");
    expect(bestText(kind({ best }), "speed")).toBe("95%");
  });

  it("is null when the chosen one is already the most accurate", () => {
    const k = kind({});
    expect(bestText({ ...k, best: { to: k.to, label: k.label, ...k.evidence } }, "cost")).toBeNull();
  });

  it("keeps what is wrong with a run and leaves out the advice written for the command line", () => {
    expect(whyNot("Routes need at least two of them, and only Requesty · gpt-4.1 answered in this run. Run the benchmark with more, such as --routers openrouter=openai/gpt-4o-mini.")).toBe(
      "Routes need at least two of them, and only Requesty · gpt-4.1 answered in this run.",
    );
    expect(whyNot("One sentence only")).toBe("One sentence only");
  });

  it("warns about words from prompts only when the file has them and they are the user's own", () => {
    const own = [{ prompt: "refund please" }];
    expect(holdsPrompts(result("by-kind"), own)).toBe(true);
    expect(holdsPrompts(result("single"), own)).toBe(false);
    expect(holdsPrompts(result("by-kind"), [{}])).toBe(false);
  });
});

describe("foldKinds", () => {
  const some = (n: number, routed: boolean) => Array.from({ length: n }, (_, i) => kind({ kind: `${routed ? "own" : "few"} ${i}`, tasks: routed ? 20 : 2, routed }));

  it("puts the kinds that share the default route in one row", () => {
    const { shown, others } = foldKinds([...some(3, true), ...some(40, false)]);
    expect(shown.map((k) => k.kind)).toEqual(["own 0", "own 1", "own 2"]);
    expect(others).toEqual({ kinds: 40, tasks: 80 });
  });

  it("keeps the name of a single one", () => {
    expect(foldKinds([...some(2, true), ...some(1, false)])).toEqual({ shown: [...some(2, true), ...some(1, false)], others: null });
  });

  it("shows at most 12 kinds with a route of their own", () => {
    const { shown, others } = foldKinds([...some(15, true), ...some(2, false)]);
    expect(shown).toHaveLength(12);
    expect(others).toEqual({ kinds: 2, tasks: 4 });
    expect(foldKinds(some(12, true)).shown).toHaveLength(12);
  });
});

describe("ownTasksFix", () => {
  const NPX = "npx github:TCYTseven/TejRouter";

  it("is null for the built-in tasks, which the Benchmark page can run again", () => {
    const run = ownRun();
    expect(ownTasksFix({ ...run, tasks: run.tasks.map((t) => ({ ...t, suiteId: "math" })) })).toBeNull();
  });

  it("learns again with the tasks file when only the prompts are missing", () => {
    // The smallest run that can be learned from once its prompts are known.
    const run = ownRun({ prompts: false, tasks: 10 });
    expect([learns(run), learns(run, new Map(run.tasks.map((t, i) => [t.id, `${PROMPTS[t.category]} ${i}`])))]).toEqual([false, true]);
    expect(ownTasksFix(run)?.command).toBe(`${NPX} learn run-1 --tasks prompts.jsonl`);
  });

  it("runs the benchmark again when there are too few tasks, with or without the prompts", () => {
    for (const prompts of [true, false]) {
      const run = ownRun({ prompts, tasks: 9 });
      expect(learns(run, new Map(run.tasks.map((t) => [t.id, "text"])))).toBe(false);
      expect(ownTasksFix(run)).toEqual({
        text: "Run at least 10 of your tasks to the end from the command line, with your file in place of prompts.jsonl.",
        command: `${NPX} bench --tasks prompts.jsonl --routers openrouter=small,requesty=big`,
      });
    }
  });

  it("says to finish a run that was stopped before enough tasks went to every router", () => {
    const run = ownRun({ over: { aborted: true } });
    const samples = run.samples.filter((s) => s.providerId === "openrouter" || Number(s.taskId.split("/")[1]) < 5);
    expect(learns({ ...run, samples })).toBe(false);
    expect(ownTasksFix({ ...run, samples })).toEqual({ text: expect.stringMatching(/to the end/), command: expect.stringContaining(" bench ") });
  });

  it("adds a second model when the run had one, and never the same one", () => {
    const routers = (target: string) => ownTasksFix(ownRun({ targets: [target] }))?.command.split("--routers ")[1];
    expect(routers("requesty=gpt-4.1")).toBe("requesty=gpt-4.1,openrouter=openai/gpt-4o-mini");
    expect(routers("openrouter=openai/gpt-4o-mini")).toBe("openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5");
  });

  it("does not compare a practice router with a real one", () => {
    const routers = (...targets: string[]) => ownTasksFix(ownRun({ targets, tasks: 5 }))?.command.split("--routers ")[1];
    expect(routers("sim-greedy")).toBe("openrouter=openai/gpt-4o-mini,openrouter=anthropic/claude-sonnet-4.5");
    expect(routers("sim-greedy", "sim-oracle")).toBe("sim-greedy,sim-oracle");
  });

  it("asks for routers that answer when all but one failed", () => {
    const run = ownRun();
    const samples = run.samples.map((s) => (s.providerId === "requesty" ? { ...s, result: { ...s.result, ok: false } } : s));
    expect(learns({ ...run, samples })).toBe(false);
    expect(ownTasksFix({ ...run, samples })).toEqual({
      text: expect.stringMatching(/at least two routers or models/),
      command: `${NPX} bench --tasks prompts.jsonl --routers openrouter=small,requesty=big`,
    });
  });

  it("leaves out a router this version does not know, which the command would refuse", () => {
    const run = ownRun();
    const arms = run.arms.map((a) => (a.providerId === "requesty" ? { ...a, providerId: "gone" } : a));
    expect(learns({ ...run, arms })).toBe(false);
    expect(ownTasksFix({ ...run, arms })?.command).toMatch(/--routers openrouter=small,openrouter=openai\/gpt-4o-mini$/);
  });

  it("quotes a model name from a saved run that the shell would read as more than a name", () => {
    const run = ownRun({ targets: ["openrouter=a b'; echo hi"] });
    expect(ownTasksFix(run)?.command).toMatch(/--routers 'openrouter=a b'\\''; echo hi,openrouter=openai\/gpt-4o-mini'$/);
  });
});
