import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { RouterTarget } from "@/lib/providers/openai";
import { getProviderSpec } from "@/lib/providers/registry";

/** A stand-in router for tests: a real server on a free port that answers what the test scripts. */
export interface Upstream {
  url: string;
  seen: { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[];
  /** Connections opened so far, and how many of them are still open. */
  opened: number;
  open: number;
  /** Calls whose connection was cut before the reply was complete. */
  cut: number;
  close(): Promise<void>;
}

export type Answer = (res: ServerResponse, body: Record<string, unknown>, call: number) => unknown;

export async function startUpstream(answer: Answer): Promise<Upstream> {
  const up: Upstream = { url: "", seen: [], opened: 0, open: 0, cut: 0, close: async () => {} };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    up.seen.push({ path: req.url ?? "", headers: req.headers, body });
    res.on("close", () => {
      if (!res.writableFinished) up.cut++;
    });
    await answer(res, body, up.seen.length);
  });
  server.on("connection", (socket) => {
    up.opened++;
    up.open++;
    socket.on("close", () => up.open--);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  up.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  up.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return up;
}

export function routerAt(providerId: string, url: string, over: Partial<RouterTarget> = {}): RouterTarget {
  return { spec: getProviderSpec(providerId)!, apiKey: `key-of-${providerId}`, baseUrl: url, defaultModel: "its-default", ...over };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

export function completion(content: string, more: Record<string, unknown> = {}) {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "openai/gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    ...more,
  };
}

export const chunk = (delta: object, finish_reason: string | null = null, more: object = {}) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "openai/gpt-4o-mini",
  choices: [{ index: 0, delta, finish_reason }],
  ...more,
});

export const event = (payload: unknown) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;

/** A complete stream saying `words`, as OpenAI sends it: role, text, finish, usage, [DONE]. */
export function streamed(words: string[], usage: object = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }): string[] {
  return [
    event(chunk({ role: "assistant", content: "" })),
    ...words.map((w) => event(chunk({ content: w }))),
    event(chunk({}, "stop")),
    event({ ...chunk({}), choices: [], usage }),
    event("[DONE]"),
  ];
}

export function sendStream(res: ServerResponse, parts: (string | Uint8Array)[], type = "text/event-stream"): void {
  res.writeHead(200, { "content-type": type });
  for (const p of parts) res.write(p);
  res.end();
}
