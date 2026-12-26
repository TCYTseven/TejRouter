import { describe, expect, it } from "vitest";
import { formatTarget, parseTarget, RoutesError } from "./targets";

describe("parseTarget", () => {
  it("reads a router, and a router with a pinned model", () => {
    expect(parseTarget("openrouter")).toEqual({ providerId: "openrouter" });
    expect(parseTarget("  openrouter = openai/gpt-4o-mini ")).toEqual({ providerId: "openrouter", model: "openai/gpt-4o-mini" });
  });

  it("splits at the first =, so a model id may contain one", () => {
    expect(parseTarget("custom=ft:model=v2")).toEqual({ providerId: "custom", model: "ft:model=v2" });
  });

  it("round-trips through formatTarget", () => {
    for (const t of ["openrouter", "openrouter=openai/gpt-4o-mini", "sim-oracle=sim/large"]) expect(formatTarget(parseTarget(t))).toBe(t);
    expect(formatTarget({ providerId: "ramp", model: "  " })).toBe("ramp");
  });

  it("says what is wrong and what to write instead", () => {
    const message = (text: string) => {
      try {
        parseTarget(text);
      } catch (e) {
        expect(e).toBeInstanceOf(RoutesError);
        return (e as Error).message;
      }
      throw new Error(`"${text}" was accepted`);
    };
    expect(message(" ")).toMatch(/^A router or model is missing\./);
    expect(message("openruoter=x")).toMatch(/Unknown router "openruoter".*openrouter/);
    expect(message("openai/gpt-4o-mini")).toMatch(/openrouter=openai\/gpt-4o-mini/);
    expect(message("openrouter=")).toMatch(/names no model/);
    expect(message("constructor")).toMatch(/Unknown router/);
  });
});
