import { describe, expect, it } from "vitest";
import { parseTasksFile } from "@/lib/bench/custom";
import { grade } from "@/lib/bench/graders";
import { mulberry32, randInt } from "@/lib/stats/rng";
import type { ChatMessage } from "@/lib/types";
import { collectTasks, gradeableAnswer, settle, tellLabelsApart, toJsonl, type CollectedTask } from "./collect";
import type { TrafficRecord } from "./types";

let n = 0;
function record(prompt: string | ChatMessage[], reply: string | undefined, over: Partial<TrafficRecord> = {}): TrafficRecord {
  n++;
  return {
    id: `r${n}`,
    at: n,
    asked: "auto",
    kind: "facts",
    reason: "recognised",
    target: "openrouter=openai/gpt-4o-mini",
    servedModel: "openai/gpt-4o-mini",
    ok: true,
    status: 200,
    stream: false,
    latencyMs: 900,
    firstTokenMs: null,
    promptTokens: 10,
    completionTokens: 5,
    costUsd: 0.001,
    costSource: "reported",
    failed: [],
    messages: typeof prompt === "string" ? [{ role: "user", content: prompt }] : prompt,
    reply,
    ...over,
  };
}

const expected = (reply: string) => gradeableAnswer(reply)?.expected;
/** What another reply scores against the answer taken from one reply. */
const scored = (from: string, reply: string) => {
  const answer = gradeableAnswer(from);
  if (!answer) throw new Error(`nothing taken from ${from}`);
  return grade(parseTasksFile(JSON.stringify({ prompt: "?", ...answer })).tasks[0], reply);
};
const accepts = (from: string, reply: string) => scored(from, reply).correct;
const reasons = (records: TrafficRecord[], limit?: number) => Object.fromEntries(collectTasks(records, { limit }).skipped.map((s) => [s.reason, s.count]));

describe("gradeableAnswer", () => {
  it("reads short answers, without the dressing around them", () => {
    for (const reply of ["Paris", "Paris.", "**Paris**", "**Paris.**", '"Paris"', "“Paris”", "- Paris", "Paris 🇫🇷", "City: Paris", "**City:** Paris", "Answer: Paris", "**Answer:** Paris", "Answer: **Paris**.", "The answer is Paris.", "The capital of France is **Paris**.", "```\nParis\n```", "<think>\nFrance, so Lyon? No.\n</think>\n\nParis"]) {
      expect([reply, gradeableAnswer(reply)]).toEqual([reply, { expected: "Paris" }]);
    }
  });

  it("reads numbers as numbers", () => {
    const cases: [string, number][] = [["42", 42], ["42.", 42], ["$1,234.50", 1234.5], ["Total: $45.20", 45.2], ["€1,200", 1200], ["−5", -5], ["42%", 42], [".5", 0.5], ["0", 0], ["x = 5", 5], ["\\boxed{42}", 42], ["The total is **$1,234.50**.", 1234.5], ["40 + 2 = 42, so:\n\nAnswer: 42", 42]];
    for (const [reply, value] of cases) expect([reply, gradeableAnswer(reply)]).toEqual([reply, { expected: value }]);
  });

  it("does not mistake codes and dates for amounts", () => {
    expect(gradeableAnswer("02139")).toEqual({ expected: "02139", grader: "contains" });
    expect(gradeableAnswer("12345678901234567890")).toEqual({ expected: "12345678901234567890", grader: "contains" });
    expect(gradeableAnswer("12,34")).toEqual({ expected: "12,34", grader: "contains" });
    expect(expected("2024-03-05")).toBe("2024-03-05");
    expect(expected("3/4")).toBe("3/4");
    // The default tolerance would take a phone number that is off by one, or any rate this small.
    expect([accepts("5551234567", "Call 5,551,234,567"), accepts("5551234567", "5551234568")]).toEqual([true, false]);
    expect([accepts("0.00012", "0.00012"), accepts("0.00012", "0.000121")]).toEqual([true, false]);
  });

  it("takes yes or no from a reply that explains itself, and tells them apart", () => {
    expect([expected("Yes"), expected("Yes, 17 is prime."), expected("✅ yes"), expected("No, it is not allowed.")]).toEqual(["Yes", "Yes", "Yes", "No"]);
    expect(accepts("No.", "Yes, there is no limit.")).toBe(false);
    expect(accepts("Yes.", "No, never.")).toBe(false);
    expect(expected("No. 10 Downing Street")).toBe("No. 10 Downing Street");
    expect(expected("Yes, I can help with that!")).toBeUndefined();
  });

  it("gives a wrong answer to a no nothing, also one that says neither yes nor no", () => {
    for (const reply of ["No", "**No.**", "Answer: No", "no, never", "It depends on the country.\nNo"]) expect([reply, scored("No", reply).score]).toEqual([reply, 1]);
    for (const reply of ["Yes", "Maybe", "", "{}", "I do not know", "I cannot help with that request", "Nothing", "No, because yes"]) expect([reply, scored("No", reply).score]).toEqual([reply, 0]);
  });

  it("reads the letter of a multiple choice answer", () => {
    for (const reply of ["B", "(B)", "B) 42", "Answer: B", "The answer is **B**."]) expect([reply, expected(reply)]).toEqual([reply, "B"]);
    expect([accepts("B", "The answer is B"), accepts("B", "Both A and B fit, so C.")]).toEqual([true, false]);
  });

  it("keeps the fields of a JSON reply that another router could match", () => {
    const reply = JSON.stringify({
      name: "Ana Silva",
      age: 31,
      member: true,
      phone: null,
      fax: "",
      address: { city: "Porto", note: "Second floor", geo: { lat: 41.1 } },
      sentiment: "negative",
      confidence: 0.97,
      relevance_score: 0.4,
      final_score: 3,
      topics: ["late delivery", "refund"],
      reason: "Late parcel",
      reply: "We are sorry that your parcel arrived late.",
    });
    const want = { name: "Ana Silva", age: 31, member: true, phone: null, fax: null, address: { city: "Porto", geo: { lat: 41.1 } }, sentiment: "negative", final_score: 3 };
    for (const r of [reply, `\`\`\`json\n${reply}\n\`\`\``, `Here is the JSON you asked for:\n\n\`\`\`json\n${reply}\n\`\`\`\nLet me know if it helps!`, `Result: ${reply}`]) expect(gradeableAnswer(r)).toEqual({ expected: want });
    expect(accepts(reply, JSON.stringify({ ...JSON.parse(reply), confidence: 0.8, reason: "The parcel was late", topics: [] }))).toBe(true);
    expect(accepts(reply, JSON.stringify({ ...JSON.parse(reply), address: { city: "Lisbon", geo: { lat: 41.1 } } }))).toBe(false);
  });

  it("keeps a JSON field called __proto__", () => {
    const answer = gradeableAnswer('{"__proto__": "x", "constructor": 2}')!;
    expect(JSON.stringify(answer.expected)).toBe('{"__proto__":"x","constructor":2}');
    expect(accepts('{"__proto__": "x"}', '{"__proto__": "y"}')).toBe(false);
  });

  it("returns null for JSON with nothing to compare", () => {
    for (const reply of ["{}", '{"summary": "Fine"}', '{"a": null, "b": {"c": null}}', "[1, 2, 3]", '[{"a": 1}, {"a": 2}]', 'Result: [{"a": 1}]', '{"a": 1}\n{"a": 2}', '{"a": 1, "b": "cut o', '```json\n{"a": 1', '{"a": 1e999}']) {
      expect([reply, gradeableAnswer(reply)]).toEqual([reply, null]);
    }
  });

  it("does not take an example inside a longer explanation for the answer", () => {
    const talk = "First install the package and then open the settings file in your editor of choice. After that you need to add these lines at the top of the file, save it, and restart:";
    expect(gradeableAnswer(`${talk}\n\n\`\`\`json\n{"port": 3000}\n\`\`\``)).toBeNull();
    expect(gradeableAnswer('```json\n{"a": 1}\n```\nor\n```json\n{"a": 2}\n```')).toBeNull();
  });

  it("returns null for replies that need a judge or are not answers", () => {
    const replies = [
      "", "   \n ", "...", "👍", "<think>Hmm</think>",
      "The capital of France is Paris.", "It’s Paris", "La capital de Francia es París.", "法国的首都是巴黎。",
      "I'm sorry, but I can't help with that.", "I can’t assist with that request.", "Sorry, no.",
      "Hello! How can I help you today?", "Hi there!", "Which file do you mean?",
      "The capital of France is", "Paris...", "Paris,", "```\nParis",
      "Paris[1]", "[link](https://example.com)", "| a | b |", "```python\na = 1\nb = 2\n```",
      "Q: one?\nAnswer: a\nQ: two?\nAnswer: b", "Answer: red\norange\nyellow", "Answer:\n- red\n- orange",
      "Paris is the capital and most populous city of France, on the river Seine", "Paris\nLyon",
    ];
    for (const reply of replies) expect([reply, gradeableAnswer(reply)]).toEqual([reply, null]);
  });

  it("keeps names that only look like sentences", () => {
    for (const reply of ["IT support", "World War I", "Life Is Beautiful", "The Lord of the Rings", "St. Paul's Cathedral", "10:30 am", "123 Main Street, Springfield, IL 62704", "アメリカ合衆国", "git reset --hard HEAD~1", "__init__"]) {
      expect(gradeableAnswer(reply)).toEqual({ expected: reply });
    }
  });

  it("is quick on very large and hostile replies", () => {
    const big = 5_000_000;
    const replies = ["x".repeat(big), `a${" ".repeat(big)}b`, `a${" ".repeat(49_000)}b`, `{"a":"${"x".repeat(big)}"}`, `${'{"a":'.repeat(8_000)}1${"}".repeat(8_000)}`, "{".repeat(49_000), "`".repeat(49_999), "*".repeat(49_000), `Answer: ${"🙂 ".repeat(15_000)}x`, ",".repeat(49_000)];
    const started = performance.now();
    for (const r of replies) expect(gradeableAnswer(r)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("collectTasks", () => {
  it("writes system and prompt, and keeps messages for longer conversations", () => {
    const chat: ChatMessage[] = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Capital of France?" },
      { role: "assistant", content: "Paris" },
      { role: "user", content: "And of Spain?" },
    ];
    const { tasks } = collectTasks([
      record(chat, "Madrid."),
      record([{ role: "system", content: "Be brief.\n" }, { role: "user", content: " 6 x 7? " }], "42", { kind: "math" }),
      record("Is 7 prime?", "Yes", { kind: null }),
    ]);
    expect(tasks).toEqual([
      { id: expect.any(String), category: "unsorted", prompt: "Is 7 prime?", expected: "Yes" },
      { id: expect.any(String), category: "math", system: "Be brief.\n", prompt: " 6 x 7? ", expected: 42 },
      { id: expect.any(String), category: "facts", messages: chat, expected: "Madrid" },
    ]);
  });

  it("counts every record it leaves out under one reason", () => {
    const { ok, ...rest } = record("a", "Paris");
    const records = [
      { ...rest, ok },
      record("b", "Paris", { ok: false }),
      record("c", "Paris", { cancelled: true }),
      record("d", undefined),
      record("e", "Paris", { messages: undefined }),
      record([{ role: "user", content: "f" }, { role: "assistant", content: "{" }], '"a": 1}'),
      record([], "Paris"),
      record([{ role: "tool" as "user", content: "g" }], "Paris"),
      record("h", ""),
      record("i", "word ".repeat(50)),
    ];
    const { tasks, skipped } = collectTasks(records);
    expect(tasks).toHaveLength(1);
    expect(tasks.length + skipped.reduce((s, x) => s + x.count, 0)).toBe(records.length);
    expect(skipped.map((s) => s.count)).toEqual([3, 2, 1, 1, 1, 1]);
  });

  it("uses the newest reply that can be checked for a prompt asked more than once", () => {
    const records = [record("Capital of Australia?", "Sydney"), record("Capital of Australia?", "Canberra"), record("Capital of Australia?", "I'm sorry, but I can't help with that.")];
    const { tasks, skipped } = collectTasks([records[1], records[2], records[0]]);
    expect(tasks.map((t) => t.expected)).toEqual(["Canberra"]);
    expect(skipped.map((s) => s.count)).toEqual([1, 1]);
  });

  it("gives a prompt the same id whatever else is in the log, and different prompts different ids", () => {
    const id = collectTasks([record("What is 2+2?", "4", { kind: "math" })]).tasks[0].id;
    expect(collectTasks([record("other", "5"), record("What is 2+2?", "Four", { kind: null }), record("more", "6")]).tasks[1].id).toBe(id);
    expect(id).toMatch(/^log-[a-z0-9]{14}$/);
    const asSystem = collectTasks([record([{ role: "system", content: "Be brief." }, { role: "user", content: "What is 2+2?" }], "4")]).tasks[0].id;
    expect(asSystem).not.toBe(id);
    const many = collectTasks(Array.from({ length: 5000 }, (_, i) => record(`Question ${i}`, String(i))), { limit: Infinity }).tasks;
    expect(new Set(many.map((t) => t.id)).size).toBe(5000);
  });

  it("spreads the limit over the kinds and takes the newest of each", () => {
    const records = [
      ...Array.from({ length: 30 }, (_, i) => record(`common ${i}`, String(i), { kind: "common" })),
      record("rare 1", "1", { kind: "__proto__" }),
      record("rare 2", "2", { kind: "constructor" }),
      ...Array.from({ length: 30 }, (_, i) => record(`other ${i}`, String(i), { kind: "other" })),
    ];
    const { tasks, skipped } = collectTasks(records, { limit: 10 });
    const of = (kind: string) => tasks.filter((t) => t.category === kind).map((t) => t.expected);
    expect([of("common"), of("other"), of("__proto__"), of("constructor")]).toEqual([[29, 28, 27, 26], [29, 28, 27, 26], [1], [2]]);
    expect(skipped).toEqual([{ reason: "over the limit of 10 tasks", count: 52 }]);
    expect(collectTasks(records).tasks).toHaveLength(50);
    expect(collectTasks(records, { limit: 0 }).tasks).toEqual([]);
  });

  it("does not accept a negated label for the plain one once the log shows both", () => {
    const { tasks } = collectTasks([record("mail 1", "spam"), record("mail 2", "not_spam"), record("mail 3", "Spam."), record("mail 4", "billing")]);
    const suite = parseTasksFile(toJsonl(tasks)).tasks;
    const verdicts = suite.map((t) => [grade(t, "Spam").correct, grade(t, "not_spam").correct]);
    expect(tasks.map((t) => t.expected)).toEqual(["billing", "Spam", "not_spam", "spam"]);
    expect(verdicts).toEqual([[false, false], [true, false], [false, true], [true, false]]);
    expect(tasks[0].grader).toBeUndefined();
  });

  /** What each reply scores on the task made from `prompt`. */
  const scores = (tasks: ReturnType<typeof collectTasks>["tasks"], prompt: string, replies: string[]) => {
    const task = parseTasksFile(toJsonl(tasks.filter((t) => t.prompt === prompt))).tasks[0];
    return replies.map((r) => grade(task, r).score);
  };
  const labelled = (kind: string, label: string, count: number) => Array.from({ length: count }, (_, i) => record(`${kind} ${label} ${i}`, label, { kind }));

  it("gives no part of the score to the opposite label or to a reply without a label", () => {
    const { tasks } = collectTasks([record("a", "Spam"), record("b", "not spam"), record("c", "Éligible"), record("d", "non éligible")]);
    expect(scores(tasks, "a", ["spam", "Answer: **Spam**", "It is\nspam.", "not spam", "Not  Spam", "maybe", "", "spammy"])).toEqual([1, 1, 1, 0, 0, 0, 0, 0]);
    expect(scores(tasks, "c", ["éligible", "eligible", "ÉLIGIBLE", "Non éligible", "non eligible"])).toEqual([1, 1, 1, 0, 0]);
  });

  it("does not mind accents that the expected answer does not have", () => {
    const { tasks } = collectTasks([record("a", "eligible"), record("b", "non eligible"), record("c", "No")]);
    expect(scores(tasks, "a", ["éligible", "E\u0301ligible", "non éligible"])).toEqual([1, 1, 0]);
    expect(scores(tasks, "c", ["No", "No, it is not.", "Noël", "Yes and no", ""])).toEqual([1, 1, 0, 0, 0]);
  });

  it("does not accept a label that starts with a yes or no for the plain one", () => {
    const { tasks } = collectTasks(["Yes", "Yes with conditions", "No", "No opinion"].flatMap((label) => labelled("poll", label, 3)));
    expect(scores(tasks, "poll No 0", ["No", "No, never", "No opinion", "Yes", ""])).toEqual([1, 1, 0, 0, 0]);
    expect(scores(tasks, "poll Yes 0", ["Yes", "Yes with conditions", "No"])).toEqual([1, 0, 0]);
    expect(scores(tasks, "poll No opinion 0", ["No opinion", "No"])).toEqual([1, 0]);
  });

  it("takes two wordings of one label by different models for the same answer", () => {
    const by = (servedModel: string, records: TrafficRecord[]) => records.map((r) => ({ ...r, servedModel }));
    const { tasks, labels } = collectTasks([...by("a", labelled("priority", "High", 3)), ...by("b", labelled("priority", "High priority", 3)), ...by("b", labelled("priority", "Low priority", 3))]);
    expect(scores(tasks, "priority High 0", ["High", "High priority", "Low priority"])).toEqual([1, 1, 0]);
    // The same between the app's model and a reference that answers in its place.
    const answered = [0, 1, 2].map((i) => ({ task: { id: `x${i}`, category: "priority", prompt: `p${i}`, expected: "High" }, reply: "High" }));
    tellLabelsApart(answered, [...labels.filter((l) => l.by === "b"), ...answered.map(({ task }) => ({ ...task, by: "strong" }))]);
    expect(answered.map((a) => (a.task as { grader?: unknown }).grader)).toEqual([undefined, undefined, undefined]);
  });

  it("does not accept a longer label of the same kind for a shorter one", () => {
    const { tasks } = collectTasks([...labelled("priority", "High", 3), ...labelled("priority", "Very high", 3), ...labelled("priority", "Low", 3), ...labelled("tide", "High", 3)]);
    expect(scores(tasks, "priority High 0", ["High", "very high", "Low"])).toEqual([1, 0, 0]);
    expect(scores(tasks, "priority Very high 0", ["very high", "High"])).toEqual([1, 0]);
    expect(scores(tasks, "tide High 0", ["High", "Very high"])).toEqual([1, 1]);
  });

  it("still accepts a fuller answer when the texts are not labels that come back", () => {
    const { tasks } = collectTasks([record("Capital of France?", "Paris"), record("Where is the Louvre?", "Paris"), record("Where was Sartre born?", "Paris"), record("Where is the Eiffel Tower?", "Paris, France")]);
    expect(scores(tasks, "Capital of France?", ["Paris, France"])).toEqual([1]);
  });

  it("does not accept another of the answers a prompt offers, however rare it is in the log", () => {
    const asks = (question: string, reply: string, i = 0) => record(`${question} Item ${i}`, reply);
    const contract = "Is this contract compliant or not compliant?";
    const poll = "Answer Yes, No or No opinion.";
    const level = 'Reply with "low", "high" or "very high".';
    const { tasks } = collectTasks([asks(contract, "Compliant"), asks("Say compliant/non-compliant.", "Compliant"), asks(poll, "No"), asks(poll, "No opinion", 1), asks(level, "High"), asks(level, "Very high", 1)]);
    expect(scores(tasks, `${contract} Item 0`, ["compliant", "Not compliant"])).toEqual([1, 0]);
    expect(scores(tasks, "Say compliant/non-compliant. Item 0", ["compliant", "Non-compliant"])).toEqual([1, 0]);
    expect(scores(tasks, `${poll} Item 0`, ["No", "No opinion"])).toEqual([1, 0]);
    expect(scores(tasks, `${level} Item 0`, ["high", "very high"])).toEqual([1, 0]);
  });

  it.each([
    "Rate it:\n- High - serious\n- Very high - outage\nTicket",
    "1 = low, 2 = high, 3 = very high. Ticket",
    "low = 1, high = 2, very high = 3. Ticket",
    "Somewhere from low to high to very high. Ticket",
    "Use high for bugs, very high for outages. Ticket",
    "Say high, or very high if it blocks work. Ticket",
    "Is this a low, medium, high or very high priority ticket? Ticket",
    "Answer either high or very high. Ticket",
    "Classify the severity as high, very high, medium or low. Ticket",
    "Is it high, very high, medium or low? Ticket",
    "Return high, very high or low. Ticket",
    "The severity can be high, very high or low. Ticket",
  ])("sees both answers in %j", (question) => {
    const { tasks } = collectTasks([record(`${question} 1`, "High"), record(`${question} 2`, "Very high")]);
    expect(scores(tasks, `${question} 1`, ["High", "Very high"])).toEqual([1, 0]);
  });

  it.each([
    ["Is the claim supported, partially supported, or not supported by the evidence?", "Supported", "Partially supported"],
    ["Should this claim be approved, partially approved or denied?", "Approved", "Partially approved"],
    ["Priorität: niedrig, mittel, hoch oder sehr hoch?", "Hoch", "Sehr hoch"],
    ["Prioridad: baja, media, alta o muy alta", "Alta", "Muy alta"],
    ["Priorité : faible, moyen, élevé ou très élevé", "Élevé", "Très élevé"],
    ["Antworte mit relevant oder nicht relevant.", "Relevant", "Nicht relevant"],
    ["Это спам или не спам?", "Спам", "Не спам"],
    ["只回答是或不是", "是", "不是"],
    ["优先级：低、中、高、最高", "高", "最高"],
    ["優先度を低、中、高、最高から選んでください。", "高", "最高"],
  ])("sees both answers in %j as well", (question, short, long) => {
    const { tasks } = collectTasks([record(`${question} (1)`, short), record(`${question} (2)`, long)]);
    expect(scores(tasks, `${question} (1)`, [short, long])).toEqual([1, 0]);
  });

  it.each([
    ["one of the labels in full", "Classify as one of: high priority, medium priority, low priority. T", "High", "High priority"],
    ["a label of two words", "Intent, one of: refund request, order status, other. T", "Refund", "Refund request"],
    ["a fuller answer from the text", "Which city was this invoice issued in? Acme, 5 Rue de la Paix, Paris, France. Invoice", "Paris", "Paris, France"],
  ])("still accepts %s, which the prompt has and the shorter one not", (_name, question, short, long) => {
    const { tasks } = collectTasks([record(`${question} 1`, short), record(`${question} 2`, long)]);
    expect(scores(tasks, `${question} 1`, [short, long])).toEqual([1, 1]);
  });

  it("stays quick when thousands of prompts have different short answers", () => {
    const records = Array.from({ length: 4000 }, (_, i) => record(`Give the name of the sender of message ${i}`, `Sender ${i.toString(36)}`));
    const started = performance.now();
    expect(collectTasks(records).tasks).toHaveLength(50);
    expect(performance.now() - started).toBeLessThan(3000);
  }, 60_000);

  it("still accepts a longer wording that the prompt has in passing", () => {
    const question = "Is this a high priority ticket? High or low.";
    const { tasks } = collectTasks([record(question, "High"), record("Another ticket", "High priority", { servedModel: "b" })]);
    expect(scores(tasks, question, ["High", "High priority"])).toEqual([1, 1]);
  });

  it("tells labels apart that only the log shows, for answers from somewhere else", () => {
    const { labels } = collectTasks([record("mail 1", "not spam"), record("mail 2", "spam")], { limit: 1 });
    expect(labels.map((l) => l.expected)).toEqual(["spam", "not spam"]);
    const task = { id: "x", category: "facts", prompt: "mail 1", expected: "spam" };
    tellLabelsApart([{ task, reply: "spam" }], labels);
    expect(scores([task], "mail 1", ["spam", "not spam"])).toEqual([1, 0]);
  });

  it("leaves out short texts that were made up, but not names that were looked up", () => {
    expect(reasons([record(`Generate a concise title for this chat:\n${"bla ".repeat(200)}`, "Quarterly Sales Report")])).toEqual({ "the prompt asks for something made up, such as a title": 1 });
    expect(collectTasks([record("Provide the name of the author of Emma.", "Jane Austen")]).tasks).toHaveLength(1);
    expect(collectTasks([record("Create a JSON object with the name and age.", '{"name": "Ana", "age": 3}')]).tasks).toHaveLength(1);
  });
});

describe("settling between the app and a reference model", () => {
  const between = (prompt: string, appReply: string, referenceReply: string) => {
    const side = (reply: string) => {
      const chat: ChatMessage[] = [{ role: "user", content: prompt }];
      const answer = gradeableAnswer(reply, chat);
      if (!answer) throw new Error(`nothing taken from ${reply}`);
      return { task: { id: "x", category: "k", prompt, ...answer } as CollectedTask, reply };
    };
    const [app, reference] = [side(appReply), side(referenceReply)];
    tellLabelsApart([app, reference], [{ ...app.task, by: "app" }, { ...reference.task, by: "reference" }]);
    const { tasks, agreed } = settle([app], [reference]);
    return [tasks[0].expected, agreed];
  };

  const same: [string, string, string, string | number][] = [
    ["What priority does ticket 1 have?", "High", "High priority", "High"],
    ["What is the sentiment of this review?", "Negative", "Negative sentiment", "Negative"],
    ["Classify as one of: high priority, medium priority, low priority.", "High", "High priority", "High"],
    ["Is this a high priority ticket? High or low.", "High", "High priority", "High"],
    ["How many days are in 2 weeks?", "14", "14 days", 14],
    ["How far is it?", "42", "42 km", 42],
    ["Is this review positive or negative?", "Positive", "Positive sentiment", "Positive"],
    ["Rate the urgency as low, medium or high.", "High", "High priority", "High"],
    ["What does it cost?", "$45.20", "45.20 USD", 45.2],
    ["What does it cost?", "1,250.00", "USD 1,250.00", 1250],
    ["What does it cost?", "€1250", "EUR 1250", 1250],
    ["What does it cost?", "120", "120 €", 120],
    ["How fast is it?", "210", "210 km/h", 210],
    ["How large is it?", "85", "85 m²", 85],
    ["How cold is it?", "4", "4 °C", 4],
    ["How far is the moon?", "384,400", "About 384,400 km", 384400],
    ["How thick is it?", "5", "5 millimetres", 5],
    ["How many open tickets are left?", "7", "7 tickets", 7],
  ];
  it.each(same)("%s Takes the shorter wording: %s for %s", (prompt, app, reference, expected) => expect(between(prompt, app, reference)).toEqual([expected, 1]));

  const kept: [string, string, string, string | number, number][] = [
    // The same answer, as it is.
    ["What is 6*7? A) 36 B) 42 C) 48", "42", "B) 42", "B", 1],
    ["How many days are in 2 weeks?", "14 days", "14", 14, 1],
    // One that says more, which may matter.
    ["Where is the Louvre?", "Paris", "Paris, France", "Paris, France", 0],
    ["Which team? Billing Support, Technical Support or Sales.", "Support", "Technical Support", "Technical Support", 0],
    ["Extract the customer's full name.\n\nCustomer: Maria Garcia Lopez\nOrder: 8841", "Maria Garcia", "Maria Garcia Lopez", "Maria Garcia Lopez", 0],
    ["Full name?\n\nFirst name: Maria\nLast name: Garcia", "Maria", "Maria Garcia", "Maria Garcia", 0],
    ["When is it due?\n\nDue: 5 March 2019", "March 2019", "5 March 2019", "5 March 2019", 0],
    ["Which product is it?\n\nProduct: iPhone 15 Pro Max", "iPhone 15", "iPhone 15 Pro Max", "iPhone 15 Pro Max", 0],
    ["Which country?\n\nCountry: South Sudan", "Sudan", "South Sudan", "South Sudan", 0],
    ["What was ordered?\n\nI got a blue shirt, but my order was a red shirt.", "Red", "Red shirt", "Red shirt", 1],
    // Another answer, in spite of a word in common.
    ["Rate the statement on a scale from strongly disagree to strongly agree.", "Agree", "Strongly agree", "Strongly agree", 0],
    ["Skala von sehr niedrig bis sehr hoch", "Hoch", "Sehr hoch", "Sehr hoch", 0],
    ["Escala de muy baja a muy alta", "Alta", "Muy alta", "Muy alta", 0],
    ["Échelle de très faible à très élevée", "Élevée", "Très élevée", "Très élevée", 0],
    ["Ist der Text relevant?", "Relevant", "Nicht relevant", "Nicht relevant", 0],
    ["客户满意吗？", "满意", "不满意", "不满意", 0],
    ["Should this claim be approved or denied?", "Approved", "Approved with conditions", "Approved with conditions", 0],
    ["Is the risk low or high?", "Low", "Low to medium", "Low to medium", 0],
    ["What was the revenue in Q3?\n\nRevenue in Q3 was $4.2M.", "4.2", "$4.2M", "$4.2M", 0],
    ["How many users?\n\n50K users", "50", "50K", "50K", 0],
    ["When does it start?", "5", "5 pm", "5 pm", 0],
    ["When does it start?", "5", "5 May", "5 May", 0],
    ["When does it start?", "5", "May 5", "May 5", 0],
    ["When does it start?", "5", "MAY 5", "MAY 5", 0],
    ["When was the city founded?", "42", "42 BC", "42 BC", 0],
    ["¿Cuáles fueron los ingresos?\n\nIngresos: 42 millones de euros", "42", "42 millones", "42 millones", 0],
    ["How large is the budget?", "5", "$5 m", "$5 m", 0],
    ["Which priority? 1. high 2. high priority", "High", "High priority", "High priority", 0],
    ["Which planet is larger, Jupiter or Saturn?", "Saturn", "Between Jupiter and Saturn, the larger planet is **Jupiter**.", "Jupiter", 0],
    ["Which planet is larger, Jupiter or Saturn?", "Between Jupiter and Saturn, the larger planet is **Saturn**.", "Jupiter", "Jupiter", 0],
    ["What is the capital of Australia, Sydney or Canberra?", "Sydney", "Canberra (not Sydney)", "Canberra (not Sydney)", 0],
    ["How compliant is this policy?", "Compliant", "Partially compliant", "Partially compliant", 0],
    ["What is the risk?", "High", "Very high", "Very high", 0],
    ["When was the company founded?", "2019", "March 2019", "March 2019", 0],
    ["When was it?", "1969", "July 20, 1969", "July 20, 1969", 0],
    ["How many people work there?", "50", "11-50", "11-50", 0],
    ["How many people live there?", "42", "42 million", "42 million", 0],
  ];
  it.each(kept)("%s Keeps the reference's answer: %s for %s", (prompt, app, reference, expected, agreed) => expect(between(prompt, app, reference)).toEqual([expected, agreed]));
});

describe("fields of a JSON reply", () => {
  const chat = (content: string): ChatMessage[] => [{ role: "user", content }];
  const reply = '{"full_name": "Ana Silva", "age": 31, "extra": "x"}';

  it("keeps only the fields the prompt names", () => {
    expect(gradeableAnswer(reply, chat("Return JSON with the Full Name and AGE."))).toEqual({ expected: { full_name: "Ana Silva", age: 31 } });
    expect(gradeableAnswer(reply)).toEqual({ expected: JSON.parse(reply) });
  });

  it("leaves out replies shaped by a schema that is not in the messages", () => {
    expect(reasons([record("Ana Silva (31) called.", reply)])).toEqual({ "the prompt does not name the fields of the JSON reply, so another router would pick its own": 1 });
  });
});

describe("round trip through the tasks file and the graders", () => {
  const CORES = [
    "Paris", "42", "-17", "$1,234.50", "3.5%", "0.0004", "1999", "007", "18005551234", "98765432109876543210", "Yes", "no", "True", "B", "(C)", "not spam", "São Paulo", "東京", "Größe 42", "O'Brien & Sons", "C++", "a.b*c?", "10:30 am", "2024-03-05", "1/2", "12,34",
    "New York City", "Washington, D.C.", "snake_case_name", "/usr/local/bin", "user@example.com", "https://example.com/?q=1&r=2", "100 km/h", "x > 5", "<b>bold</b>", "E = mc^2", "\\frac{1}{2}", "Line\u2028separator", "tab\there", "\ud800 lone", "Answer", "answer is 5", "Yes and no", "No, yes",
    '{"a": 1}', '{"name": "Ana", "tags": ["x"], "n": {"m": 2.50, "k": null}, "s": "30"}', '{"a b": "x", "a.b": 2, "": 0}', '{"q": "say \\"hi\\" {x} ```"}', '{"d": -0, "e": 1e21, "t": "TRUE", "u": "Unknown", "v": "ﬁ"}', '{\n  "ok": false\n}', "{}", "[]", "null", "", " ", "I'm sorry, I can't.", "The cat sat on the mat.", "word ".repeat(40),
  ];
  const WRAPS: ((s: string) => string)[] = [
    (s) => s,
    (s) => `${s}.`,
    (s) => `  ${s}\n\n`,
    (s) => `**${s}**`,
    (s) => `**${s}.**`,
    (s) => `"${s}"`,
    (s) => `\`${s}\``,
    (s) => `\`\`\`\n${s}\n\`\`\``,
    (s) => `\`\`\`json\n${s}\n\`\`\`\nHope this helps!`,
    (s) => `Answer: ${s}`,
    (s) => `Let me think. 3 + 4 = 7.\n\n**Final answer:** ${s}`,
    (s) => `Answer: **${s}**\n\nThat follows from 1 and 2.`,
    (s) => `The answer is ${s}.`,
    (s) => `The result for 2024 is **${s}**.`,
    (s) => `Result: ${s}`,
    (s) => `**Result:** ${s} 🎉`,
    (s) => `Yes, ${s}`,
    (s) => `No, ${s}!`,
    (s) => `- ${s}`,
    (s) => `<think>\n1 or 2? Yes.\n</think>\n${s}`,
    (s) => `${s}\n${s}`,
    (s) => `${s} [1]`,
    (s) => s.slice(0, Math.ceil(s.length / 2)),
    (s) => `${s}\r\n`,
  ];

  /** Collects each reply, writes the file, reads it back and grades the reply with what came out. */
  function check(replies: string[]): number {
    const system = { role: "system" as const, content: "Line one\nline \u2028 two" };
    const records = replies.map((reply, i) => {
      const user = { role: "user" as const, content: `#${i} "quoted"\n// not a comment\n${reply}` };
      return record([[user], [system, user], [user, { role: "assistant" as const, content: "Go on" }, user]][i % 3], reply, { kind: ["__proto__", " spaced  out ", "", "facturación\n🧾", null][i % 5] });
    });
    const { tasks, skipped } = collectTasks(records, { limit: Infinity });
    expect(tasks.length + skipped.reduce((s, x) => s + x.count, 0)).toBe(records.length);
    if (!tasks.length) return 0;
    const suite = parseTasksFile(toJsonl(tasks)).tasks;
    expect(suite).toHaveLength(tasks.length);
    const byChat = new Map(records.map((r) => [JSON.stringify(r.messages), r]));
    for (const [i, task] of suite.entries()) {
      const r = byChat.get(JSON.stringify(task.messages))!;
      expect(task.id).toBe(`custom/${tasks[i].id}`);
      expect(task.category).toBe(r.kind?.trim() || "unsorted");
      expect([r.reply, task.grader, grade(task, r.reply!).correct]).toEqual([r.reply, task.grader, true]);
      expect([r.reply, grade(task, "").correct, grade(task, "{}").correct]).toEqual([r.reply, false, false]);
      // Fields of a JSON answer count one by one; everything else is right or wrong.
      if (task.grader.kind !== "json") expect([r.reply, grade(task, "").score, grade(task, "{}").score]).toEqual([r.reply, 0, 0]);
    }
    return tasks.length;
  }

  it("grades the reply each task came from as correct, for every answer in every wrapping", () => {
    const replies = CORES.flatMap((c) => WRAPS.map((w) => w(c)));
    expect(check(replies)).toBeGreaterThan(replies.length / 2);
  });

  it("holds for replies put together at random", () => {
    const rand = mulberry32(7);
    const pick = <T>(xs: T[]) => xs[randInt(rand, xs.length)];
    const joins = [" ", ", ", ". ", ": ", "\n", " = ", " **", "`", "", "\n\nAnswer: ", " is "];
    const replies = Array.from({ length: 4000 }, () => {
      let s = pick(CORES);
      for (let k = randInt(rand, 3); k > 0; k--) s += pick(joins) + pick(CORES);
      return pick(WRAPS)(pick(WRAPS)(s));
    });
    expect(check(replies)).toBeGreaterThan(500);
  });

  it("accepts the same answer worded another way and rejects a different one", () => {
    const answers = ["Paris", "42", "$1,234.50", "007", "18005551234", "B", "São Paulo", "東京", "New York City", "https://example.com/?q=1", '{"a": 1, "b": "x"}', '{"a": 2, "b": "x"}'];
    const wordings: ((s: string) => string)[] = [(s) => s, (s) => `Answer: ${s}`, (s) => `**${s}**`, (s) => `I worked it out.\n\nThe answer is: ${s}`, (s) => `\`\`\`\n${s}\n\`\`\``];
    for (const a of answers)
      for (const from of wordings.slice(0, 3))
        for (const b of answers) for (const w of wordings) expect([from(a), w(b), accepts(from(a), w(b))]).toEqual([from(a), w(b), a === b]);
  });
});
