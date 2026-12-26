import { describe, expect, it } from "vitest";
import type { KindReport, LearnResult } from "@/lib/routes/learn";
import { bestText, holdsPrompts, routesLead, whyNot } from "./routes-copy";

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

describe("routes panel copy", () => {
  it("says one model or one router is enough, whichever the winner is", () => {
    expect(routesLead(result("single"), false)).toBe("On this run, use one model for everything.");
    expect(routesLead(result("single"), true)).toBe("On this run, use one router for everything.");
    expect(routesLead(result("by-kind"), true)).toBe("On this run, splitting by kind of task paid off.");
  });

  it("shows what the most accurate target gets in the unit being compared", () => {
    expect(bestText(kind({}), "cost")).toBe("95% at $0.0023");
    expect(bestText(kind({}), "accuracy")).toBe("95% at $0.0023");
    expect(bestText(kind({}), "speed")).toBe("95% in 1.50 s");
  });

  it("leaves out a cost or time nobody reported instead of printing a dash", () => {
    const best = { ...kind({}).best, costUsd: null, latencyMs: null };
    expect(bestText(kind({ best }), "cost")).toBe("95%");
    expect(bestText(kind({ best }), "speed")).toBe("95%");
  });

  it("is null when the chosen target is already the most accurate", () => {
    const k = kind({});
    expect(bestText({ ...k, best: { to: k.to, label: k.label, ...k.evidence } }, "cost")).toBeNull();
  });

  it("keeps what is wrong with a run and leaves the command line advice to the button", () => {
    expect(whyNot("Routes need at least two targets to choose between, and only Requesty · gpt-4.1 answered in this run. Run the benchmark with more, such as --routers openrouter=openai/gpt-4o-mini.")).toBe(
      "Routes need at least two targets to choose between, and only Requesty · gpt-4.1 answered in this run.",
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
