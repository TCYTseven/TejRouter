import { describe, expect, it } from "vitest";
import { createSseSplitter, sseData } from "./sse";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** Splits a stream that arrives in pieces of `size` bytes. */
function split(stream: Uint8Array, size: number) {
  const s = createSseSplitter();
  const events = [];
  for (let i = 0; i < stream.length; i += size) events.push(...s.push(stream.subarray(i, i + size)));
  return [...events, ...s.flush()];
}

describe("createSseSplitter", () => {
  const lf = `: OPENROUTER PROCESSING\n\ndata: {"a":"héllo 🙂 日本語"}\n\nevent: x\nid: 7\ndata:{"b":2}\n\ndata: [DONE]\n\n`;

  it.each([
    ["\\n", lf],
    ["\\r\\n", lf.replaceAll("\n", "\r\n")],
  ])("gives the same events and bytes wherever the network cuts the stream (%s)", (_name, stream) => {
    const whole = bytes(stream);
    for (let size = 1; size <= whole.length; size++) {
      const events = split(whole, size);
      expect(events.map((e) => e.data)).toEqual([null, '{"a":"héllo 🙂 日本語"}', '{"b":2}', "[DONE]"]);
      expect(events.map((e) => text(e.raw)).join("")).toBe(stream);
    }
  });

  it("joins data split over several lines, and tells JSON null from no JSON", () => {
    const events = split(bytes('data: {"a":\ndata: 1}\n\ndata: null\n\ndata: oops\n\n'), 5);
    expect(events.map((e) => e.json)).toEqual([{ a: 1 }, null, undefined]);
    expect(events[2].data).toBe("oops");
  });

  it("completes a last event that lacks its blank line, and drops one cut off halfway", () => {
    expect(split(bytes("data: [DONE]"), 4).map((e) => text(e.raw))).toEqual(["data: [DONE]\n\n"]);
    expect(split(bytes('data: {"a":1}\n\ndata: {"choices":[{"del'), 7)).toHaveLength(1);
    expect(split(bytes("data: 1\n\n: bye"), 7)).toHaveLength(1);
  });

  it("does not mistake a line ending cut in two for a blank line", () => {
    const s = createSseSplitter();
    expect(s.push(bytes("data: 1\r"))).toEqual([]);
    expect(s.push(bytes("\ndata: 2\r\n\r"))).toEqual([]);
    expect(s.push(bytes("\n")).map((e) => e.data)).toEqual(["1\n2"]);
  });

  it("reads an 8 MB event in small pieces without slowing down", () => {
    const big = sseData({ image: "x".repeat(8 * 1024 * 1024) });
    const started = performance.now();
    const events = split(big, 1400);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(events).toHaveLength(1);
    expect(Buffer.compare(events[0].raw, big)).toBe(0);
  });
});
