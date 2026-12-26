import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { errorResponse, type Gateway } from "./gateway";

/**
 * Puts a gateway on a port. The server spends money for whoever can reach it, and any web page open
 * in a browser can send requests to localhost, so it turns away what a page could send: requests
 * with a foreign Origin, form posts, and host names that merely point at this machine.
 */

const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** How long replies in progress may take to finish once the server is closing. */
const CLOSE_GRACE_MS = 5_000;

export interface GatewayServer {
  server: Server;
  /** Where the server can be reached from this machine, without a trailing slash. */
  url: string;
  /** Stops taking requests, gives replies in progress a few seconds, and ends every connection. */
  close(graceMs?: number): Promise<void>;
}

/** The host of an Origin or Host header in its plain form, or null when it is not one. */
function hostname(authority: string): string | null {
  if (/[/\\@?#\s]/.test(authority)) return null;
  try {
    return new URL(`http://${authority}`).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return null;
  }
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

function isLoopbackOrigin(origin: string): boolean {
  const host = hostname(/^https?:\/\/(.+)$/i.exec(origin)?.[1] ?? "/");
  return host != null && isLoopback(host);
}

/**
 * DNS rebinding: a page on evil.example can make that name resolve to 127.0.0.1 and then read the
 * replies. An address cannot be rebound, and nobody can register a name under .internal
 * (host.docker.internal is how containers reach this machine).
 */
function isTrustedHost(header: string): boolean {
  const host = hostname(header);
  return host != null && (isLoopback(host) || isIP(host) !== 0 || host.endsWith(".internal"));
}

/** Why this request is turned away before its body is read, or null. */
function guard(req: IncomingMessage, bound: string): Response | null {
  const refuse = (status: number, message: string, code: string) => errorResponse(status, message, "invalid_request_error", code);
  const { origin, host } = req.headers;
  if (host !== undefined && isLoopback(hostname(bound.includes(":") ? `[${bound}]` : bound) ?? "") && !isTrustedHost(host)) {
    return refuse(403, "This server only answers requests made to this machine by its own name or address.", "forbidden_host");
  }
  if (origin !== undefined && !isLoopbackOrigin(origin)) return refuse(403, "This server does not answer requests from web pages.", "forbidden_origin");
  if (req.method === "POST" && req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return refuse(415, "Send the request as JSON, with the header Content-Type: application/json.", "unsupported_media_type");
  }
  return null;
}

/** The whole body, or null when it is too large. It is read to the end either way, so the caller is there to hear about it. */
async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    else chunks.length = 0;
  }
  return size <= MAX_BODY_BYTES ? Buffer.concat(chunks) : null;
}

/** Resolves when the caller has caught up, or has left. */
function writable(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const go = () => {
      res.off("drain", go);
      res.off("close", go);
      resolve();
    };
    res.on("drain", go);
    res.on("close", go);
  });
}

/** Writes a response at the speed the caller reads it. */
async function write(res: ServerResponse, response: Response, withBody: boolean): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body || !withBody) {
    response.body?.cancel().catch(() => {});
    return void res.end();
  }
  const reader = response.body.getReader();
  const gone = () => void reader.cancel().catch(() => {});
  res.once("close", gone);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || res.destroyed) break;
      if (!res.write(value) && !res.destroyed) await writable(res);
    }
    res.end();
  } finally {
    res.off("close", gone);
    gone();
  }
}

async function respond(gateway: Gateway, bound: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const refused = guard(req, bound);
  if (refused) {
    req.resume();
    return write(res, refused, true);
  }
  let body: Buffer | null = null;
  if (req.method === "POST") {
    body = await readBody(req);
    if (!body) return write(res, errorResponse(413, `The request body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB.`, "invalid_request_error", "request_too_large"), true);
  }

  const hungUp = new AbortController();
  const onClose = () => hungUp.abort();
  res.once("close", onClose);
  const headers = new Headers();
  for (const name of ["authorization", "content-type"] as const) {
    const value = req.headers[name];
    if (value) headers.set(name, value);
  }
  const request = new Request(new URL(req.url ?? "/", "http://localhost"), { method: req.method, headers, body: body as Uint8Array<ArrayBuffer> | null, signal: hungUp.signal });
  try {
    await write(res, await gateway.handle(request), req.method !== "HEAD");
  } finally {
    res.off("close", onClose);
  }
}

/** Starts listening. Rejects with the system's error when it cannot, such as EADDRINUSE when the port is taken. */
export async function serveGateway(gateway: Gateway, { host, port }: { host: string; port: number }): Promise<GatewayServer> {
  const inFlight = new Set<Promise<void>>();
  let closing = false;
  const server = createServer((req, res) => {
    // A caller that disconnects shows up as an error on either side; "close" is where it is handled.
    req.on("error", () => {});
    res.on("error", () => {});
    const work = respond(gateway, host, req, res)
      .catch((e) => {
        if (res.headersSent || res.destroyed) return void res.destroy();
        const failure = errorResponse(500, `TejRouter failed: ${e instanceof Error ? e.message : String(e)}`, "internal_error", "internal_error");
        return write(res, failure, true).catch(() => {});
      })
      .finally(() => {
        inFlight.delete(work);
        if (closing) setImmediate(() => server.closeIdleConnections());
      });
    inFlight.add(work);
  });
  server.listen(port, host);
  await once(server, "listening");
  // Such as too many open files: one connection is lost, the server goes on.
  server.on("error", (e) => console.error(`tejrouter: ${e.message}`));

  const { port: actual } = server.address() as AddressInfo;
  // Listening on every address is not an address to call.
  const reachable = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return {
    server,
    url: `http://${reachable.includes(":") ? `[${reachable}]` : reachable}:${actual}`,
    async close(graceMs = CLOSE_GRACE_MS) {
      closing = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const cut = setTimeout(() => server.closeAllConnections(), graceMs);
      await closed;
      clearTimeout(cut);
      await Promise.allSettled(inFlight);
    },
  };
}
