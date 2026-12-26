import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrafficLog, readTraffic, trafficDir } from "./log";
import type { TrafficRecord } from "./types";

const DAY = 86_400_000;
const NOON = Date.UTC(2026, 4, 10, 12);

function record(over: Partial<TrafficRecord> = {}): TrafficRecord {
  return {
    id: "r1",
    at: NOON,
    asked: "auto",
    kind: "code",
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
    ...over,
  };
}

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "tejrouter-traffic-"));
  dir = path.join(root, "traffic");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const ids = async () => (await readTraffic({ dir })).records.map((r) => r.id);

describe("trafficDir", () => {
  it("is data/traffic unless TEJROUTER_TRAFFIC_DIR says otherwise", () => {
    vi.stubEnv("TEJROUTER_TRAFFIC_DIR", "");
    expect(trafficDir()).toBe(path.join(process.cwd(), "data", "traffic"));
    vi.stubEnv("TEJROUTER_TRAFFIC_DIR", dir);
    expect(trafficDir()).toBe(dir);
  });
});

describe("createTrafficLog", () => {
  it("writes records in order, one line each, and reads them back whole", async () => {
    const log = createTrafficLog(dir);
    const written = Array.from({ length: 50 }, (_, i) => record({ id: `r${i}`, at: NOON + i }));
    for (const r of written) log.append(r);
    await log.flush();
    expect(readdirSync(dir).sort()).toEqual([".gitignore", "2026-05-10.jsonl"]);
    expect(readFileSync(path.join(dir, "2026-05-10.jsonl"), "utf8").trimEnd().split("\n")).toHaveLength(50);
    expect(await readTraffic({ dir })).toEqual({ records: written, skipped: 0 });
  });

  it("keeps prompts out of git and readable only by their owner", async () => {
    const log = createTrafficLog(dir);
    log.append(record());
    await log.flush();
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8").trim()).toBe("*");
    if (process.platform !== "win32") expect(statSync(path.join(dir, "2026-05-10.jsonl")).mode & 0o777).toBe(0o600);
  });

  it("does not hide other files from git when pointed at a directory that has some", async () => {
    mkdirSync(dir);
    writeFileSync(path.join(dir, "main.ts"), "");
    const log = createTrafficLog(dir);
    log.append(record());
    await log.flush();
    expect(existsSync(path.join(dir, ".gitignore"))).toBe(false);
    expect(await ids()).toEqual(["r1"]);
  });

  it("adds the .gitignore to an empty directory made by hand, and leaves an existing one alone", async () => {
    mkdirSync(dir);
    const log = createTrafficLog(dir);
    log.append(record());
    await log.flush();
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
    writeFileSync(path.join(dir, ".gitignore"), "mine\n");
    const again = createTrafficLog(dir);
    again.append(record());
    await again.flush();
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("mine\n");
  });

  it("starts a new file at midnight UTC, by the time of the request", async () => {
    const midnight = Date.UTC(2026, 11, 31) + DAY;
    const log = createTrafficLog(dir);
    log.append(record({ id: "late", at: midnight - 1 }));
    log.append(record({ id: "early", at: midnight }));
    log.append(record({ id: "slow", at: midnight - 2 }));
    await log.flush();
    const lines = (day: string) => readFileSync(path.join(dir, `${day}.jsonl`), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l).id);
    expect(lines("2026-12-31")).toEqual(["late", "slow"]);
    expect(lines("2027-01-01")).toEqual(["early"]);
    expect(await ids()).toEqual(["slow", "late", "early"]);
  });

  it("keeps lines whole when two logs write large replies to the same file at once", async () => {
    // Above 512 KB, fs.appendFile splits one string over several writes, which would interleave.
    const reply = "x".repeat(1_500_000);
    const logs = [createTrafficLog(dir), createTrafficLog(dir)];
    for (let i = 0; i < 8; i++) logs.forEach((log, l) => log.append(record({ id: `${l}-${i}`, at: NOON + i, reply: `${l}${reply}` })));
    await Promise.all(logs.map((l) => l.flush()));
    const { records, skipped } = await readTraffic({ dir });
    expect(skipped).toBe(0);
    expect(records).toHaveLength(16);
    expect(records.every((r) => r.reply === `${r.id[0]}${reply}`)).toBe(true);
    for (const l of ["0", "1"]) expect(records.filter((r) => r.id[0] === l).map((r) => r.id)).toEqual(Array.from({ length: 8 }, (_, i) => `${l}-${i}`));
  });

  it("does not glue a record to the torn line a crash left behind", async () => {
    mkdirSync(dir);
    writeFileSync(path.join(dir, "2026-05-10.jsonl"), `${JSON.stringify(record({ id: "before" }))}\n{"id":"torn","at":17`);
    const log = createTrafficLog(dir);
    log.append(record({ id: "after" }));
    await log.flush();
    log.append(record({ id: "later" }));
    await log.flush();
    const { records, skipped } = await readTraffic({ dir });
    expect(records.map((r) => r.id)).toEqual(["before", "after", "later"]);
    expect(skipped).toBe(1);
  });

  it("warns once when the disk refuses, keeps going, and recovers when it can write again", async () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    writeFileSync(dir, "a file where the directory should be");
    const log = createTrafficLog(dir);
    for (let i = 0; i < 3; i++) {
      log.append(record());
      await log.flush();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(dir);
    rmSync(dir);
    log.append(record({ id: "recovered" }));
    await log.flush();
    expect(await ids()).toEqual(["recovered"]);
  });

  it("carries on when the directory is deleted while serving", async () => {
    const log = createTrafficLog(dir);
    log.append(record({ id: "gone" }));
    await log.flush();
    rmSync(dir, { recursive: true });
    log.append(record({ id: "back" }));
    await log.flush();
    expect(await ids()).toEqual(["back"]);
    expect(existsSync(path.join(dir, ".gitignore"))).toBe(true);
  });

  it("never throws on a record that cannot be written as JSON", async () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const log = createTrafficLog(dir);
    expect(() => log.append(record({ promptTokens: BigInt(1) as unknown as number }))).not.toThrow();
    expect(() => log.append(record({ at: NaN }))).not.toThrow();
    log.append(record({ id: "fine" }));
    await log.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await ids()).toEqual(["fine"]);
  });

  it("logs the record as it was when appended", async () => {
    const log = createTrafficLog(dir);
    const r = record({ id: "original" });
    log.append(r);
    r.id = "changed";
    await log.flush();
    expect(await ids()).toEqual(["original"]);
  });
});

describe("readTraffic", () => {
  it("is empty before anything was logged", async () => {
    expect(await readTraffic({ dir })).toEqual({ records: [], skipped: 0 });
  });

  it("counts lines it cannot use and ignores blank lines and other files", async () => {
    mkdirSync(dir);
    writeFileSync(path.join(dir, "notes.jsonl"), "not a log\n");
    const file = path.join(dir, "2026-05-10.jsonl");
    writeFileSync(file, `${JSON.stringify(record())}\r\n\n[]\nnull\n{"id":"x"}\n${JSON.stringify(record({ id: "r2" })).slice(0, -20)}\n`);
    appendFileSync(file, JSON.stringify(record({ id: "no newline yet" })));
    const { records, skipped } = await readTraffic({ dir });
    expect(records.map((r) => r.id)).toEqual(["r1", "no newline yet"]);
    expect(skipped).toBe(4);
  });

  it("keeps line separators and characters that span read chunks intact", async () => {
    // Node's readline would split at U+2028, and a 64 KB chunk can end inside an emoji.
    const reply = `first\u2028second\u2029third ${"🙂é".repeat(60_000)}`;
    const log = createTrafficLog(dir);
    log.append(record({ reply }));
    await log.flush();
    const { records, skipped } = await readTraffic({ dir });
    expect(skipped).toBe(0);
    expect(records[0].reply === reply).toBe(true);
  });

  it("returns only requests since a time, across day files", async () => {
    const log = createTrafficLog(dir);
    [-3, -1, 0, 1].forEach((d) => log.append(record({ id: `d${d}`, at: NOON + d * DAY })));
    await log.flush();
    expect((await readTraffic({ dir, since: NOON - DAY })).records.map((r) => r.id)).toEqual(["d-1", "d0", "d1"]);
    expect((await readTraffic({ dir, since: NOON - DAY + 1 })).records.map((r) => r.id)).toEqual(["d0", "d1"]);
    expect((await readTraffic({ dir, since: NOON + 9 * DAY })).records).toEqual([]);
  });
});
