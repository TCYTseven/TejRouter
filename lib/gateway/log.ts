import { createReadStream } from "node:fs";
import { mkdir, open, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TrafficRecord } from "./types";

/**
 * The traffic log `tejrouter serve` writes and `usage` and `collect` read: one JSON line per
 * request, one file per UTC day (`2026-05-10.jsonl`), named after the time of the request.
 * Several servers can share a directory, and a file cut short by a crash loses only its last line.
 */

/** Resolved per call so tests (and deployments) can point it elsewhere via TEJROUTER_TRAFFIC_DIR. */
export function trafficDir(): string {
  // User data, not app code: keep it out of output file tracing.
  return path.resolve(/*turbopackIgnore: true*/ process.env.TEJROUTER_TRAFFIC_DIR || path.join(process.cwd(), "data", "traffic"));
}

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const NEWLINE = 10;

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

export interface TrafficLog {
  /** Queue a record. Never throws and never waits for the disk. */
  append(record: TrafficRecord): void;
  /** Resolves when everything appended so far has been written (or given up on, with a warning). */
  flush(): Promise<void>;
}

export function createTrafficLog(dir: string = trafficDir()): TrafficLog {
  let queue: { file: string; line: string }[] = [];
  let writing: Promise<void> = Promise.resolve();
  let checkedIgnore = false;
  let warned = false;

  const warn = (e: unknown) => {
    if (warned) return;
    warned = true;
    process.stderr.write(`Could not write to the traffic log in ${dir}: ${e instanceof Error ? e.message : String(e)}. Requests still work, but some are missing from the log.\n`);
  };

  async function drain(): Promise<void> {
    const batch = queue;
    queue = [];
    try {
      // The first directory made, or undefined when all of them were there.
      const made = await mkdir(dir, { recursive: true });
      if (made || !checkedIgnore) await ignoreInGit(dir);
      checkedIgnore = true;
    } catch (e) {
      return warn(e);
    }
    for (let i = 0; i < batch.length; ) {
      const { file } = batch[i];
      const lines: string[] = [];
      while (i < batch.length && batch[i].file === file) lines.push(batch[i++].line);
      await appendLines(path.join(dir, file), lines).catch(warn);
    }
  }

  return {
    append(record) {
      try {
        const entry = { file: `${utcDay(record.at)}.jsonl`, line: JSON.stringify(record) };
        if (queue.push(entry) === 1) writing = writing.then(drain);
      } catch (e) {
        warn(e);
      }
    },
    flush: () => writing,
  };
}

/** Recorded prompts must not end up in a commit, but a directory that holds other files is not ours to ignore. */
async function ignoreInGit(dir: string): Promise<void> {
  if ((await readdir(dir)).every((f) => DAY_FILE.test(f))) await writeFile(path.join(dir, ".gitignore"), "*\n");
}

/**
 * Each line goes out in a single write to a file opened for appending, so lines from two
 * processes never mix (fs.appendFile splits long ones). A last line torn by a crash is closed
 * off first, or it would swallow the next record too.
 */
async function appendLines(file: string, lines: string[]): Promise<void> {
  const handle = await open(file, "a+", 0o600);
  try {
    const { size } = await handle.stat();
    const last = Buffer.alloc(1);
    let torn = size > 0 && (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] !== NEWLINE;
    for (const line of lines) {
      const bytes = Buffer.from(`${torn ? "\n" : ""}${line}\n`, "utf8");
      torn = false;
      for (let sent = 0; sent < bytes.length; ) sent += (await handle.write(bytes, sent, bytes.length - sent)).bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

/** Lines of a file of any size. Split by byte: node:readline also breaks at U+2028, which JSON leaves unescaped. */
async function* linesOf(file: string): AsyncGenerator<string> {
  let rest: Buffer[] = [];
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, start)) {
      yield Buffer.concat([...rest, chunk.subarray(start, end)]).toString("utf8");
      rest = [];
      start = end + 1;
    }
    if (start < chunk.length) rest.push(chunk.subarray(start));
  }
  if (rest.length) yield Buffer.concat(rest).toString("utf8");
}

const isTextOrNull = (v: unknown) => v === null || typeof v === "string";

function parseRecord(line: string): TrafficRecord | null {
  try {
    const r = JSON.parse(line) as TrafficRecord | null;
    const usable =
      r && typeof r.id === "string" && Number.isFinite(r.at) && typeof r.ok === "boolean" && typeof r.status === "number" &&
      isTextOrNull(r.kind) && isTextOrNull(r.target) && Array.isArray(r.failed);
    return usable ? r : null;
  } catch {
    return null;
  }
}

/**
 * Every logged request, oldest first, from `since` (ms) on. `skipped` counts lines that are not
 * a whole record, such as one cut short by a crash.
 */
export async function readTraffic(opts: { dir?: string; since?: number } = {}): Promise<{ records: TrafficRecord[]; skipped: number }> {
  const { dir = trafficDir(), since = -Infinity } = opts;
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => DAY_FILE.test(f)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { records: [], skipped: 0 };
    throw e;
  }
  const records: TrafficRecord[] = [];
  let skipped = 0;
  for (const file of files) {
    // A day's file holds only requests from that day.
    if (Date.parse(file.slice(0, 10)) + 86_400_000 <= since) continue;
    for await (const line of linesOf(path.join(dir, file))) {
      if (!line.trim()) continue;
      const r = parseRecord(line);
      if (!r) skipped++;
      else if (r.at >= since) records.push(r);
    }
  }
  records.sort((a, b) => a.at - b.at);
  return { records, skipped };
}
