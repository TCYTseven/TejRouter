import { mulberry32, shuffleInPlace } from "@/lib/stats";
import type { ClassifierModel } from "./types";

/**
 * Tells which kind of task a prompt is, from its words alone: no model call and no dependency.
 *
 * A prompt becomes a list of features (words, pairs of words, and a few about its shape), each
 * weighted by how rare it is in the examples. A kind is the average of its examples, and a prompt
 * goes to the kind it points most the same way as (cosine similarity). When it is not much like
 * any kind, or much like two of them, the answer is "not sure" and the default route takes it.
 */

/** Of the prompts it is sure about, the share that should be right. */
const TARGET_PRECISION = 0.9;
/** Features kept per kind, and over all kinds, so the file stays readable and small. */
const MAX_FEATURES = 100;
const MAX_FEATURES_TOTAL = 1000;
const MIN_FEATURES = 25;
/** A word in more than this share of the examples is kept whatever its weight, so it is not taken for an unknown one. */
const COMMON = 0.2;
const CALIBRATION_FOLDS = 5;
/** Longer "words" are keys, hashes and encoded files, which say nothing about the task. */
const MAX_WORD = 40;

export interface Example {
  text: string;
  kind: string;
}

interface Feature {
  name: string;
  /** Damped count: 1 + ln(times it appears). */
  value: number;
  /** A single word. A word the model has never seen makes a prompt less like every kind. */
  word: boolean;
}

/** Scripts written without spaces: their words are read as pairs of characters. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * What the built-in tasks add so that a reply can be graded, such as "End your reply with a final
 * line of the form `Answer: <number>`". No real prompt says it, so learning from it would make every
 * real prompt look unfamiliar.
 */
const FORMAT_RULES =
  /Answer briefly\.|Reply with only a single JSON object \(no prose\)\.|Reply with only the requested text: no preamble, no explanation, no quotes around it\.|Reply with a single ```javascript code block that defines [^\n]*/g;
const ANSWER_LINE = /[^.!?。！？।\n]*`Answer: [^\n]*/g;

function withoutFormatRules(text: string): string {
  const rest = text.replace(FORMAT_RULES, " ");
  // Checked first because the pattern is slow on a long text without punctuation.
  return rest.includes("`Answer: ") ? rest.replace(ANSWER_LINE, " ") : rest;
}

const CODE = /```|\bfunction\b[^\n]*[({]|=>|\bdef \w|\breturn\b[^\n]*;|[;{}]\s*$|\w\(\)/m;

export function features(raw: string): Feature[] {
  const text = withoutFormatRules(raw).normalize("NFKC");
  const words: string[] = [];
  for (const [w] of text.toLowerCase().matchAll(/\p{L}[\p{L}\p{M}'’]*/gu)) {
    const chars = UNSPACED.test(w) ? [...w] : [];
    if (chars.length > 2) for (let i = 0; i + 1 < chars.length; i++) words.push(chars[i] + chars[i + 1]);
    else if (w.length <= MAX_WORD) words.push(w);
  }
  const counts = new Map<string, number>();
  const add = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
  words.forEach((w, i) => {
    add(w);
    if (i > 0) add(`${words[i - 1]} ${w}`);
  });

  const length = text.trim().length;
  if (!length) return [];
  const digits = (text.match(/\p{N}/gu)?.length ?? 0) / length;
  const shape = [
    `#length${[80, 250, 800, 3000].filter((n) => length >= n).length}`,
    `#digits${digits === 0 ? 0 : digits < 0.03 ? 1 : digits < 0.1 ? 2 : 3}`,
    ...(CODE.test(text) ? ["#code"] : []),
    ...(/[?？؟]\s*$/m.test(text) ? ["#question"] : []),
    ...((text.trim().match(/\n/g)?.length ?? 0) >= 5 ? ["#lines"] : []),
  ];
  return [
    ...[...counts].map(([name, n]) => ({ name, value: 1 + Math.log(n), word: !name.includes(" ") })),
    ...shape.map((name) => ({ name, value: 1, word: false })),
  ];
}

/** A model with its features numbered, so scoring is array arithmetic. A weight below 0 means "not in the model". */
interface Compiled {
  weights: Float64Array;
  /** What a word outside the model weighs: as much as the rarest one in it. */
  unknown: number;
  kinds: string[];
  /** For each feature, the kinds that have it (by position in `kinds`) and how much of it. Stored this way because most kinds have few of the features. */
  centers: ([kind: number, x: number][] | undefined)[];
}

interface Doc {
  /** Feature numbers, -1 when the feature is in no example. */
  ids: Int32Array;
  values: Float64Array;
  words: Uint8Array;
}

function toDoc(list: Feature[], idOf: (name: string) => number): Doc {
  return { ids: Int32Array.from(list, (f) => idOf(f.name)), values: Float64Array.from(list, (f) => f.value), words: Uint8Array.from(list, (f) => (f.word ? 1 : 0)) };
}

function scoreDoc(m: Compiled, d: Doc): { kind: string; score: number }[] {
  const dots = new Float64Array(m.kinds.length);
  let norm = 0;
  for (let i = 0; i < d.ids.length; i++) {
    const id = d.ids[i];
    const w = id < 0 ? -1 : m.weights[id];
    if (w < 0) {
      if (d.words[i]) norm += (m.unknown * d.values[i]) ** 2;
      continue;
    }
    const x = w * d.values[i];
    norm += x * x;
    for (const [k, c] of m.centers[id] ?? []) dots[k] += x * c;
  }
  const scale = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  return m.kinds.map((kind, k) => ({ kind, score: dots[k] * scale })).sort((a, b) => b.score - a.score);
}

const lead = (s: { score: number }[]) => (s[0]?.score ?? 0) - (s[1]?.score ?? 0);
const round = (x: number, digits: number) => Number(x.toFixed(digits));

/** Trains on any subset of the same examples without reading their texts again, which cross-validation needs. */
export class ClassifierTrainer {
  private readonly names: string[] = [];
  private readonly single: boolean[] = [];
  private readonly docs: (Doc & Example)[];

  constructor(examples: Example[]) {
    const index = new Map<string, number>();
    this.docs = examples.map((e) => ({
      text: e.text,
      kind: e.kind,
      ...toDoc(features(e.text), (name) => {
        let id = index.get(name);
        if (id === undefined) {
          id = this.names.length;
          index.set(name, id);
          this.names.push(name);
          this.single.push(!name.includes(" "));
        }
        return id;
      }),
    }));
  }

  /** Train on the examples at `at` (default: all of them), with thresholds set by cross-validation among them. */
  train(at: number[] = this.docs.map((_, i) => i), seed = 1): ClassifierModel {
    const model = this.fit(at);
    const { minScore, minLead } = this.calibrate(at, seed);
    const kept: [string, number][] = [];
    const own = model.kinds.map((): [string, number][] => []);
    model.weights.forEach((w, id) => {
      if (w < 0) return;
      kept.push([this.names[id], w]);
      for (const [k, x] of model.centers[id] ?? []) if (x > 0) own[k].push([this.names[id], x]);
    });
    return {
      minScore,
      minLead,
      weights: Object.fromEntries(kept),
      kinds: Object.fromEntries(model.kinds.map((kind, k) => [kind, Object.fromEntries(own[k].sort((a, b) => b[1] - a[1]))])),
    };
  }

  private fit(at: number[]): Compiled {
    const seenIn = new Float64Array(this.names.length);
    for (const i of at) for (const id of this.docs[i].ids) seenIn[id]++;
    const n = at.length;
    const idf = seenIn.map((d) => (d > 0 ? Math.log((n + 1) / (d + 0.5)) : 0));

    const weights = new Float64Array(this.names.length).fill(-1);
    seenIn.forEach((d, id) => {
      if (this.single[id] && d > COMMON * n) weights[id] = round(idf[id], 2);
    });
    const groups = positionsBy(at.map((i) => this.docs[i].kind));
    const perKind = Math.max(MIN_FEATURES, Math.min(MAX_FEATURES, Math.floor(MAX_FEATURES_TOTAL / Math.max(1, groups.length))));
    const centers: Compiled["centers"] = new Array(this.names.length);
    // One array serves every kind in turn: with one each, hundreds of kinds would take gigabytes.
    const sum = new Float64Array(this.names.length);
    const kinds = groups.map((group, k) => {
      const used: number[] = [];
      for (const g of group) {
        const { ids, values } = this.docs[at[g]];
        let norm = 0;
        ids.forEach((id, j) => (norm += (idf[id] * values[j]) ** 2));
        ids.forEach((id, j) => {
          if (sum[id] === 0) used.push(id);
          sum[id] += (idf[id] * values[j]) / Math.sqrt(norm);
        });
      }
      // A pair of words seen once says more about that example than about its kind.
      const top = used.filter((id) => this.single[id] || seenIn[id] > 1).sort((a, b) => sum[b] - sum[a] || a - b).slice(0, perKind);
      const length = Math.sqrt(top.reduce((s, id) => s + sum[id] ** 2, 0)) || 1;
      for (const id of top) {
        (centers[id] ??= []).push([k, round(sum[id] / length, 3)]);
        weights[id] = round(idf[id], 2);
      }
      for (const id of used) sum[id] = 0;
      return this.docs[at[group[0]]].kind;
    });
    return { weights, unknown: weights.reduce((a, b) => Math.max(a, b), 0), kinds, centers };
  }

  /**
   * How sure is sure enough: classify each example with a model trained without it, then take the
   * thresholds that recognise the most prompts while at least 90% of those are right. When no
   * thresholds manage that, take the most precise ones that still recognise a tenth of them.
   */
  private calibrate(at: number[], seed: number): { minScore: number; minLead: number } {
    const tries: { score: number; next: number; lead: number; right: boolean }[] = [];
    for (const fold of promptFolds(at.map((i) => this.docs[i]), CALIBRATION_FOLDS, seed)) {
      const out = new Set(fold);
      if (out.size === at.length) continue;
      const model = this.fit(at.filter((_, j) => !out.has(j)));
      for (const j of fold) {
        const d = this.docs[at[j]];
        const s = scoreDoc(model, d);
        if (s.length) tries.push({ score: s[0].score, next: s[1]?.score ?? 0, lead: lead(s), right: s[0].kind === d.kind });
      }
    }
    // A prompt has to be more like its kind than prompts usually are like someone else's (19 in 20 of
    // them), but asking for that must not cost more than 1 in 20 of the prompts it gets right.
    const others = quantiles(tries.map((t) => t.next), 20)[19] ?? 0;
    const floor = Math.min(others, quantiles(tries.filter((t) => t.right).map((t) => t.score), 20)[1] ?? 0);
    const scores = [floor, ...quantiles(tries.map((t) => t.score), 40).filter((s) => s > floor)];
    const leads = [0, ...quantiles(tries.map((t) => t.lead), 40)];
    const atLeast = Math.max(5, tries.length / 10);
    let best = { minScore: floor, minLead: leads[leads.length - 1], precision: -1, sure: 0 };
    // Both lists go up, so of thresholds that do equally well the least strict one is kept.
    for (const minScore of scores) {
      for (const minLead of leads) {
        const sure = tries.filter((t) => t.score >= minScore && t.lead >= minLead);
        if (sure.length < atLeast) break;
        const precision = Math.min(TARGET_PRECISION, sure.filter((t) => t.right).length / sure.length);
        if (precision > best.precision || (precision === best.precision && sure.length > best.sure)) best = { minScore, minLead, precision, sure: sure.length };
      }
    }
    // Rounded up, so a threshold never lets in what it was measured to keep out.
    return { minScore: Math.ceil(best.minScore * 1000) / 1000, minLead: Math.ceil(best.minLead * 1000) / 1000 };
  }
}

/** `parts + 1` evenly spaced values of the sorted list, smallest first. */
function quantiles(xs: number[], parts: number): number[] {
  if (!xs.length) return [];
  const s = [...xs].sort((a, b) => a - b);
  return Array.from({ length: parts + 1 }, (_, i) => s[Math.min(s.length - 1, Math.floor((i * s.length) / parts))]);
}

/** The positions of each key, in the order the keys first appear. */
function positionsBy(keys: string[]): number[][] {
  const groups = new Map<string, number[]>();
  keys.forEach((key, i) => {
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  });
  return [...groups.values()];
}

/** Split positions 0..n-1 into at most `count` parts that each hold about the same share of every kind. */
export function stratifiedFolds(kinds: string[], count: number, seed: number): number[][] {
  const random = mulberry32(seed);
  const folds: number[][] = Array.from({ length: count }, () => []);
  let next = 0;
  for (const group of positionsBy(kinds)) for (const i of shuffleInPlace(random, group)) folds[next++ % count].push(i);
  return folds.filter((f) => f.length);
}

/** The same for examples, where copies of a prompt stay in one part: a copy among the others would give its kind away. */
export function promptFolds(examples: Example[], count: number, seed: number): number[][] {
  const copies = positionsBy(examples.map((e) => e.text));
  return stratifiedFolds(copies.map((group) => examples[group[0]].kind), count, seed).map((fold) => fold.flatMap((g) => copies[g]));
}

/** Learn to tell kinds of task apart from examples of each. */
export function trainClassifier(examples: Example[], opts: { seed?: number } = {}): ClassifierModel {
  return new ClassifierTrainer(examples).train(undefined, opts.seed);
}

const compiled = new WeakMap<ClassifierModel, { model: Compiled; index: Map<string, number> }>();

function compile(model: ClassifierModel) {
  let c = compiled.get(model);
  if (!c) {
    const names = Object.keys(model.weights);
    const index = new Map(names.map((name, i) => [name, i]));
    const weights = Float64Array.from(names, (name) => model.weights[name]);
    const centers: Compiled["centers"] = new Array(names.length);
    Object.values(model.kinds).forEach((own, k) => {
      for (const [name, x] of Object.entries(own)) {
        const id = index.get(name);
        if (id !== undefined) (centers[id] ??= []).push([k, x]);
      }
    });
    c = { model: { weights, unknown: weights.reduce((a, b) => Math.max(a, b), 0), kinds: Object.keys(model.kinds), centers }, index };
    compiled.set(model, c);
  }
  return c;
}

/** The kind of a prompt, or null when unsure, with how similar it is to every kind, closest first. */
export function classify(model: ClassifierModel, text: string): { kind: string | null; best: { kind: string; score: number }[] } {
  const { model: m, index } = compile(model);
  const best = scoreDoc(m, toDoc(features(text), (name) => index.get(name) ?? -1));
  const sure = best.length > 0 && best[0].score > 0 && best[0].score >= model.minScore && lead(best) >= model.minLead;
  return { kind: sure ? best[0].kind : null, best };
}
