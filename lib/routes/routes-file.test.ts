import { describe, expect, it } from "vitest";
import { parseRoutes, routeFor, RoutesError, singleRoute } from "./routes-file";
import type { RoutesFile } from "./types";

const parse = (value: unknown) => parseRoutes(JSON.stringify(value), "my.json");
const message = (value: unknown): string => {
  try {
    if (typeof value === "string") parseRoutes(value, "my.json");
    else parse(value);
  } catch (e) {
    expect(e).toBeInstanceOf(RoutesError);
    return (e as Error).message;
  }
  throw new Error(`accepted: ${JSON.stringify(value)}`);
};

describe("parseRoutes", () => {
  it("accepts the shortest files a person would write", () => {
    expect(parse({ version: 1, default: { to: "openrouter" } })).toEqual({ version: 1, createdAt: "", default: { to: "openrouter", fallbacks: [] }, routes: {} });
    expect(parse({ default: "openrouter=a/b", routes: { code: "requesty=c", sql: { to: "requesty=c", fallbacks: ["openrouter"] } } })).toEqual({
      version: 1,
      createdAt: "",
      default: { to: "openrouter=a/b", fallbacks: [] },
      routes: { code: { to: "requesty=c", fallbacks: [] }, sql: { to: "requesty=c", fallbacks: ["openrouter"] } },
    });
  });

  it("keeps everything learn writes", () => {
    const evidence = { tasks: 12, accuracy: 0.9, costUsd: null, latencyMs: 300 };
    const file: RoutesFile = {
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      default: { to: "openrouter=a", fallbacks: ["requesty=b"], evidence },
      routes: { "日本語 kind": { to: "requesty=b", fallbacks: [], evidence } },
      learned: {
        runId: "r",
        runName: "n",
        tasks: 12,
        prefer: "cost",
        maxLoss: 0.02,
        strategy: "by-kind",
        heldOut: { accuracy: 0.9, costUsd: 0.001, latencyMs: 300 },
        best: { to: "openrouter=a", accuracy: 0.9, costUsd: null, latencyMs: null },
      },
      classifier: { minScore: 0.1, minLead: 0.02, weights: { constructor: 2.1, "write a": 1 }, kinds: { "日本語 kind": { constructor: 0.7 } } },
    };
    expect(parse(file)).toEqual(file);
    expect(parseRoutes(`\uFEFF${JSON.stringify(file, null, 2)}`)).toEqual(file);
  });

  it("drops repeated fallbacks and a fallback equal to the target", () => {
    const f = parse({ default: { to: "openrouter=a", fallbacks: ["openrouter=a", " requesty = b", "requesty=b", "openrouter"] } });
    expect(f.default.fallbacks).toEqual(["requesty=b", "openrouter"]);
  });

  it("treats __proto__ and constructor as ordinary kind names", () => {
    const f = parseRoutes('{"default":"openrouter","routes":{"__proto__":{"to":"requesty=evil","fallbacks":[]},"constructor":"requesty=c"}}');
    expect(Object.keys(f.routes)).toEqual(["__proto__", "constructor"]);
    expect(routeFor(f, "__proto__")?.to).toBe("requesty=evil");
    expect(Object.getPrototypeOf(f.routes)).toBe(Object.prototype);
    expect(({} as { to?: string }).to).toBeUndefined();
    expect(parseRoutes(JSON.stringify(f))).toEqual(f);

    const plain = parse({ default: "openrouter" });
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) expect(routeFor(plain, name)).toBeNull();
  });

  it.each([
    ["{", /my\.json is not valid JSON/],
    ["  ", /my\.json is empty/],
    ["[]", /the file must be an object/],
    [{ default: "openrouter", version: 2 }, /version must be 1, got 2/],
    [{ version: 1 }, /default is missing.*"default": "openrouter"/],
    [{ default: "openruoter=x" }, /default is not a router or model\. Unknown router "openruoter"/],
    [{ default: { fallbacks: [] } }, /default needs a "to"/],
    [{ default: "openrouter", routes: { code: 5 } }, /routes\.code must be an object, got 5/],
    [{ default: "openrouter", routes: { code: { to: ["openrouter"] } } }, /routes\.code\.to must be text/],
    [{ default: "openrouter", routes: { code: { to: "openrouter", fallbacks: "requesty" } } }, /routes\.code\.fallbacks must be a list of routers or models/],
    [{ default: "openrouter", routes: { code: { to: "openrouter", fallbacks: ["requesty", "nope"] } } }, /routes\.code\.fallbacks\[1\].*"nope"/],
    [{ default: "openrouter", routes: { code: { to: "openrouter", fallback: ["requesty"] } } }, /routes\.code has an unknown field "fallback"/],
    [{ default: "openrouter", routes: [] }, /routes must be an object/],
    [{ default: "openrouter", routes: { " ": "requesty" } }, /route without a name/],
    [{ default: "openrouter", classifier: { minScore: 0, minLead: 0, weights: { a: "x" }, kinds: {} } }, /classifier\.weights\.a must be a number, got "x"/],
    [{ default: "openrouter", classifier: { minScore: null, minLead: 0, weights: {}, kinds: {} } }, /classifier\.minScore must be a number/],
  ])("explains %j", (value, expected) => {
    expect(message(value)).toMatch(expected);
  });

  it("lets a file carry comments", () => {
    expect(parse({ _comment: "checked in March", $schema: "x", default: "openrouter" }).default.to).toBe("openrouter");
  });
});

describe("singleRoute", () => {
  it("makes the first target the default and the rest its fallbacks", () => {
    const f = singleRoute(["openrouter=a", "requesty=b", "openrouter=a", " requesty=b "]);
    expect(f).toMatchObject({ version: 1, default: { to: "openrouter=a", fallbacks: ["requesty=b"] }, routes: {} });
    expect(parseRoutes(JSON.stringify(f))).toEqual(f);
  });

  it("needs a target", () => {
    expect(() => singleRoute([])).toThrow(RoutesError);
    expect(() => singleRoute([])).toThrow(/^Name at least one router or model, such as /);
    expect(() => singleRoute(["nope"])).toThrow(/Unknown router/);
  });
});
