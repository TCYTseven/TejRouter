import { describe, expect, it } from "vitest";
import { SUITES } from "@/lib/bench/suites";
import { mulberry32 } from "@/lib/stats";
import { ClassifierTrainer, classify, promptFolds, stratifiedFolds, trainClassifier, type Example } from "./classify";
import { kindOf, promptText } from "./text";

const builtIn: Example[] = SUITES.filter((s) => !s.optional).flatMap((s) => s.tasks.map((t) => ({ text: promptText(t.messages), kind: kindOf(t) })));
const model = trainClassifier(builtIn);

const NOUNS = ["invoice", "parcel", "router", "contract", "jacket", "ticket", "laptop", "garden", "museum", "bridge", "planet", "violin"];
/** Two kinds of prompt that share only their nouns. */
const twoKinds = (n: number, a = "support", b = "translation"): Example[] =>
  Array.from({ length: n }, (_, i) =>
    i % 2 ? { kind: a, text: `My ${NOUNS[i % 12]} is broken and I want a refund, please help` } : { kind: b, text: `Translate into French: the ${NOUNS[i % 12]} is near the station` },
  );

describe("the classifier taught by the built-in tasks", () => {
  it("recognises most prompts it has not seen, and is right about nine in ten of those", () => {
    const trainer = new ClassifierTrainer(builtIn);
    let sure = 0;
    let right = 0;
    for (const fold of stratifiedFolds(builtIn.map((e) => e.kind), 10, 7)) {
      const held = new Set(fold);
      const m = trainer.train(builtIn.map((_, i) => i).filter((i) => !held.has(i)));
      for (const i of fold) {
        const { kind } = classify(m, builtIn[i].text);
        if (kind !== null) sure++;
        if (kind === builtIn[i].kind) right++;
      }
    }
    expect(sure / builtIn.length).toBeGreaterThan(0.75);
    expect(right / sure).toBeGreaterThan(0.86);
  });

  it.each([
    ["Write a Python function that takes a list of dicts and groups them by a key.", "code"],
    ["Who wrote Pride and Prejudice?", "knowledge"],
    ["Solve for x: 3x + 7 = 22", "math"],
    ['Return a JSON object with keys company, role and start_date for this message: "I\'m joining Globex as an engineer on 3 March!"', "extraction"],
    ["Write a product description for a steel water bottle in under 50 words, all lowercase, no exclamation marks.", "instruction"],
    ["In which year did the Berlin Wall fall?", "knowledge"],
  ])("recognises %j", (text, kind) => {
    expect(classify(model, text).kind).toBe(kind);
  });

  it.each([
    "Draft an email to my landlord about the broken heater.",
    "Traduce esta frase al inglés: Me gustaría reservar una mesa para dos personas.",
    "I was charged twice for my subscription this month. Please refund one of the payments.",
    "昨日買った靴を返品したいのですが、どうすればいいですか",
    "zxcv qwer asdf",
    "",
    "   \n ",
  ])("is not sure about %j, which is unlike anything it was taught", (text) => {
    expect(classify(model, text).kind).toBeNull();
  });

  it("does not learn the rules for the reply that only benchmark prompts have", () => {
    expect(Object.keys(model.weights).filter((w) => /preamble|final line|form answer|answer briefly|javascript code/.test(w))).toEqual([]);
    const asked = "How many moons does Mars have?";
    expect(classify(model, `${asked} End your reply with a final line of the form \`Answer: <number>\` (just the number, no units or commas).`)).toEqual(classify(model, asked));
  });

  it("stays small enough to read, and works the same after a trip through a file", () => {
    expect(JSON.stringify(model, null, 2).length).toBeLessThan(60_000);
    const copy = JSON.parse(JSON.stringify(model));
    for (const e of builtIn) expect(classify(copy, e.text)).toEqual(classify(model, e.text));
  });

  it("is fast on ordinary prompts and on a long one without punctuation", () => {
    const texts = [...builtIn.map((e) => e.text), ...Array.from({ length: 20 }, (_, i) => `${i} ${"lorem ipsum ".repeat(330)}`)];
    for (const t of texts) classify(model, t);
    const start = performance.now();
    for (const t of texts) classify(model, t);
    expect((performance.now() - start) / texts.length).toBeLessThan(2);
  });
});

describe("trainClassifier", () => {
  it("gives the same model for the same examples", () => {
    expect(trainClassifier(builtIn, { seed: 3 })).toEqual(trainClassifier(builtIn, { seed: 3 }));
  });

  it("copes with kinds and words named like object internals", () => {
    const m = trainClassifier(twoKinds(24, "__proto__", "constructor").map((e) => ({ ...e, text: `${e.text} constructor` })));
    expect(Object.keys(m.kinds)).toEqual(["constructor", "__proto__"]);
    const copy = JSON.parse(JSON.stringify(m));
    expect(classify(copy, "My violin is broken, I want a refund").kind).toBe("__proto__");
    expect(classify(copy, "Translate into French: the violin is near the bridge").kind).toBe("constructor");
  });

  it("reads languages written without spaces", () => {
    const examples = Array.from({ length: 12 }, (_, i) => [
      { kind: "返品", text: `注文${i}の靴を返品したいです。返金してください` },
      { kind: "天気", text: `${i}日の東京の天気はどうですか` },
    ]).flat();
    const m = trainClassifier(examples);
    expect(classify(m, "昨日の帽子を返品したいです。返金はできますか").kind).toBe("返品");
    expect(classify(m, "大阪の天気はどうですか").kind).toBe("天気");
  });

  it("is not thrown off by a long system prompt that every example shares", () => {
    const shared = "You are the assistant of Acme, a shop that sells garden tools. Always answer politely, never promise a delivery date and never mention a competitor by name.\n";
    const m = trainClassifier(twoKinds(24).map((e) => ({ ...e, text: shared + e.text })));
    expect(classify(m, `${shared}My bridge is broken and I want a refund`).kind).toBe("support");
    expect(classify(m, `${shared}Translate into French: the ticket is near the museum`).kind).toBe("translation");
  });

  it("does not claim to recognise kinds that do not differ in words", () => {
    // Every prompt is about the same thing and its kind is a coin flip, so being right half the time is chance.
    const noise = Array.from({ length: 60 }, (_, i) => ({ kind: (i * 7919) % 13 < 6 ? "a" : "b", text: `Tell me about the ${NOUNS[i % 12]} and the ${NOUNS[(i * 5 + 1) % 12]}` }));
    const m = trainClassifier(noise);
    const sure = noise.filter((e) => classify(m, `What about a ${NOUNS[e.text.length % 12]}?`).kind !== null);
    expect(sure.length).toBeLessThan(noise.length / 3);
  });

  it("handles one example, one kind and no examples", () => {
    expect(classify(trainClassifier([]), "hello")).toEqual({ kind: null, best: [] });
    expect(classify(trainClassifier([{ kind: "a", text: "hello there" }]), "hello there").best[0].kind).toBe("a");
    const one = trainClassifier(twoKinds(20).filter((e) => e.kind === "support"));
    expect(classify(one, "My violin is broken and I want a refund, please help").kind).toBe("support");
    expect(classify(trainClassifier(twoKinds(20).map((e) => ({ ...e, text: "" }))), "hello").kind).toBeNull();
  });

  it("does not get surer of new prompts because its examples are repeated", () => {
    // The kinds share most of their words, so a copy of a prompt is far easier to place than a new one.
    const word = (i: number) => `w${String.fromCharCode(97 + (i % 26), 97 + ((i * 11) % 26))}`;
    const recognised = (copies: number) => {
      let sure = 0;
      for (let seed = 1; seed <= 25; seed++) {
        const random = mulberry32(seed);
        const prompts = Array.from({ length: 160 }, (_, i) => {
          const kind = "abcd"[i % 4];
          return { kind, text: Array.from({ length: 10 }, () => (random() < 0.12 ? `topic${kind}` : word(Math.floor(random() * 60)))).join(" ") };
        });
        const m = trainClassifier(Array.from({ length: copies }, () => prompts.slice(0, 60)).flat());
        sure += prompts.slice(60).filter((e) => classify(m, e.text).kind !== null).length;
      }
      return sure / 2500;
    };
    expect(Math.abs(recognised(3) - recognised(1))).toBeLessThan(0.04);
  });

  it("stays quick with hundreds of kinds", () => {
    const random = mulberry32(4);
    const word = () => Math.floor(random() ** 3 * 20_000).toString(26).replace(/\d/g, (d) => "qrstuvwxyz"[Number(d)]);
    const examples = Array.from({ length: 800 }, (_, i) => ({ kind: `kind ${i % 400}`, text: Array.from({ length: 80 }, word).join(" ") }));
    const start = performance.now();
    expect(Object.keys(trainClassifier(examples).kinds)).toHaveLength(400);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("leaves keys and encoded files out of the model", () => {
    const m = trainClassifier(twoKinds(24).map((e) => ({ ...e, text: `${e.text} ${"abcdefghij".repeat(30)}` })));
    expect(Math.max(...Object.keys(m.weights).map((w) => w.length))).toBeLessThan(100);
  });
});

describe("stratifiedFolds", () => {
  it("puts every position in one fold and spreads each kind over them", () => {
    const kinds = Array.from({ length: 50 }, (_, i) => (i < 40 ? "a" : "b"));
    const folds = stratifiedFolds(kinds, 10, 1);
    expect(folds.flat().sort((a, b) => a - b)).toEqual(kinds.map((_, i) => i));
    for (const f of folds) expect(f.map((i) => kinds[i]).sort()).toEqual(["a", "a", "a", "a", "b"]);
    expect(stratifiedFolds(["a", "b", "a"], 10, 1)).toHaveLength(3);
  });
});

describe("promptFolds", () => {
  it("keeps copies of a prompt in one part, and is stratifiedFolds when there are none", () => {
    const examples = Array.from({ length: 24 }, (_, i) => ({ kind: i % 12 < 6 ? "a" : "b", text: `prompt ${i % 12}` }));
    const folds = promptFolds(examples, 5, 1);
    expect(folds).toHaveLength(5);
    expect(folds.flat().sort((a, b) => a - b)).toEqual(examples.map((_, i) => i));
    for (const f of folds) expect(f.filter((i) => !f.includes((i + 12) % 24))).toEqual([]);
    const distinct = examples.slice(0, 12);
    expect(promptFolds(distinct, 5, 1)).toEqual(stratifiedFolds(distinct.map((e) => e.kind), 5, 1));
  });
});
