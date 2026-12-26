/**
 * Server-sent events, read as bytes. Each event keeps the exact bytes it arrived as, so the
 * gateway can pass a stream on untouched while still reading what it says.
 */

export interface SseEvent {
  /** The event as it arrived, with the blank line that ends it. */
  raw: Uint8Array;
  /** Its data lines joined, or null for a comment or a blank line. */
  data: string | null;
  /** The data parsed as JSON; undefined when there is none or it is not JSON. */
  json?: unknown;
}

export const DONE = "[DONE]";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One event carrying a JSON payload, or the closing [DONE]. */
export function sseData(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${payload === DONE ? DONE : JSON.stringify(payload)}\n\n`);
}

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    whole.set(p, at);
    at += p.length;
  }
  return whole;
}

function toEvent(raw: Uint8Array): SseEvent {
  const lines: string[] = [];
  for (const line of decoder.decode(raw).split(/\r?\n/)) {
    if (line.startsWith("data:")) lines.push(line.slice(line[5] === " " ? 6 : 5));
  }
  if (!lines.length) return { raw, data: null };
  const data = lines.join("\n");
  try {
    return { raw, data, json: JSON.parse(data) };
  } catch {
    return { raw, data };
  }
}

/**
 * Cuts a byte stream into events at blank lines (\n\n or \r\n\r\n). Chunks may break anywhere,
 * also inside a character or a line ending: text is decoded only once an event is whole.
 */
export function createSseSplitter(): { push(chunk: Uint8Array): SseEvent[]; flush(): SseEvent[] } {
  let parts: Uint8Array[] = [];
  // The part of the current line that arrived in earlier chunks: its length and last byte.
  let carried = 0;
  let last = 0;

  return {
    push(chunk) {
      const events: SseEvent[] = [];
      let start = 0;
      let line = 0;
      for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, line)) {
        const length = carried + nl - line;
        const blank = length === 0 || (length === 1 && (nl > line ? chunk[nl - 1] : last) === 13);
        carried = 0;
        line = nl + 1;
        if (!blank) continue;
        parts.push(chunk.subarray(start, line));
        events.push(toEvent(join(parts)));
        parts = [];
        start = line;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
      if (line < chunk.length) {
        carried += chunk.length - line;
        last = chunk[chunk.length - 1];
      }
      return events;
    },
    /** The last event when the stream ended without a blank line; one cut off halfway is dropped. */
    flush() {
      if (!parts.length) return [];
      const event = toEvent(join([...parts, encoder.encode("\n\n")]));
      parts = [];
      carried = 0;
      return event.json !== undefined || event.data === DONE ? [event] : [];
    },
  };
}

export interface EventReader {
  /** The next event, or null when the stream has ended. Rejects when the stream breaks. */
  next(): Promise<SseEvent | null>;
  /** Reads what is left and drops it, so the connection can be used again. */
  drain(): Promise<void>;
  cancel(): void;
}

export function readEvents(body: ReadableStream<Uint8Array>): EventReader {
  const reader = body.getReader();
  const splitter = createSseSplitter();
  const ready: SseEvent[] = [];
  let ended = false;
  return {
    async next() {
      while (!ready.length && !ended) {
        const { value, done } = await reader.read();
        ended = done;
        for (const event of done ? splitter.flush() : splitter.push(value)) ready.push(event);
      }
      return ready.shift() ?? null;
    },
    async drain() {
      while (!ended) ended = (await reader.read()).done;
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  };
}
