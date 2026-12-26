import { describe, expect, it } from "vitest";
import { SUITES } from "@/lib/bench/suites";
import { kindOf, promptText } from "./text";

const user = (content: unknown) => ({ role: "user", content });
const system = (content: unknown) => ({ role: "system", content });

describe("promptText", () => {
  it("joins the instructions and the last user message, and leaves the rest of the chat out", () => {
    expect(
      promptText([system("Be brief."), { role: "developer", content: "Use metric." }, user("first"), { role: "assistant", content: "reply" }, user("second"), { role: "tool", content: "42" }]),
    ).toBe("Be brief.\nUse metric.\nsecond");
  });

  it("reads the text parts of OpenAI content arrays and nothing else", () => {
    expect(promptText([user([{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "data:..." } }, { type: "text", text: "Be exact." }, null, "x"])])).toBe(
      "What is this?\nBe exact.",
    );
  });

  it("gives an empty text for messages without any", () => {
    expect(promptText([])).toBe("");
    expect(promptText([user(null), user(undefined)])).toBe("");
    expect(promptText([user([{ type: "image_url" }])])).toBe("");
    expect(promptText([system("Only this")])).toBe("Only this");
  });

  it("keeps the start and the end of a long message, within 4000 characters", () => {
    const text = promptText([user(`Summarise this report.${" filler".repeat(5000)} Answer in French.`)]);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toMatch(/^Summarise this report\./);
    expect(text).toMatch(/Answer in French\.$/);
  });

  it("never lets a long system prompt push out what the user asked", () => {
    const text = promptText([system("rule ".repeat(3000)), user("Translate this to German: good morning")]);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toMatch(/Translate this to German: good morning$/);

    const both = promptText([system("rule ".repeat(3000)), user(`Start ${"word ".repeat(3000)} finish`)]);
    expect(both.length).toBeLessThanOrEqual(4000);
    expect(both).toMatch(/^rule/);
    expect(both).toMatch(/Start/);
    expect(both).toMatch(/finish$/);
  });

  it("does not leave half an emoji at a cut, and is stable when applied twice", () => {
    for (const pad of ["", "a", "ab"]) {
      const once = promptText([user(pad + "🙂".repeat(4000))]);
      expect(once.isWellFormed()).toBe(true);
      expect(promptText([user(once)])).toBe(once);
    }
  });
});

describe("kindOf", () => {
  it("uses the category of your own tasks and the set of built-in ones", () => {
    expect(kindOf({ suiteId: "custom", category: "support" })).toBe("support");
    expect(kindOf({ suiteId: "custom", category: "" })).toBe("custom");
    expect(kindOf({ suiteId: "math", category: "word-problem" })).toBe("math");
  });

  it("sorts every hard and rephrased task under an ordinary kind", () => {
    const kinds = SUITES.filter((s) => s.id === "hard" || s.id === "rephrase").flatMap((s) => s.tasks.map(kindOf));
    expect(new Set(kinds)).toEqual(new Set(["code", "math", "reasoning", "extraction", "instruction", "knowledge"]));
    expect(kindOf({ suiteId: "hard", category: "hard-code" })).toBe("code");
    expect(kindOf({ suiteId: "rephrase", category: "fact" })).toBe("knowledge");
    expect(kindOf({ suiteId: "hard", category: "constructor" })).toBe("hard");
  });
});
