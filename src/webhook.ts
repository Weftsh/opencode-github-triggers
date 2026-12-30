import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WebhookConfig } from "./types.ts";

export const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Beyond this many bytes the connection is cut instead of drained. */
const HARD_LIMIT_BYTES = 4 * MAX_BODY_BYTES;
const SIGNATURE_SHAPE = /^sha256=([0-9a-f]{64})$/i;
const MAX_SEEN_DELIVERIES = 512;

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** GitHub signs the raw request body with HMAC-SHA256 and sends "sha256=<hex>". */
export function verifySignature(secret: string, body: Buffer, signature: string | undefined): boolean {
  if (!signature || !secret) return false;
  const match = SIGNATURE_SHAPE.exec(signature.trim());
  if (!match) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(match[1]!, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type Wake = (reason: string) => void;

export interface WebhookHandlerOptions {
  secret: string;
  repo: string;
  path: string;
  onWake: Wake;
  log?: (message: string) => void;
}

function reply(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

/**
 * Buffer a request body up to `limit`. An oversized body is drained without being kept and
 * reported once the client has finished sending, so the 413 response reaches the client.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too_large"> {
  return new Promise((resolve, reject) => {
    const declared = Number(header(req, "content-length"));
    let tooLarge = Number.isFinite(declared) && declared > limit;
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(tooLarge ? "too_large" : Buffer.concat(chunks));
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
      if (size > HARD_LIMIT_BYTES) {
        settled = true;
        resolve("too_large");
      }
    });
    req.on("end", finish);
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

/** The events that can change which rules match. Everything else is acknowledged and ignored. */
export function eventWakesPoll(event: string | undefined): boolean {
  return event === "issues" || event === "pull_request";
}

export function payloadRepo(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const full = (payload as { repository?: { full_name?: unknown } }).repository?.full_name;
  return typeof full === "string" ? full : undefined;
}

/**
 * Build the HTTP handler. Webhooks only say "look at GitHub now"; the next poll decides what to
 * start. A delivery is therefore never trusted for its content beyond the repository it names.
 */
export function webhookHandler(options: WebhookHandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const repo = options.repo.toLowerCase();
  // Bounded FIFO of recently seen X-GitHub-Delivery ids, so a replayed delivery cannot wake the
  // poller again. Level-triggered polling means ignoring a duplicate never loses work.
  const seenDeliveries = new Set<string>();

  return (req, res) => {
    void (async () => {
      try {
        if (req.method !== "POST") {
          res.setHeader("allow", "POST");
          reply(res, 405, { error: "method not allowed" });
          return;
        }
        let pathname: string;
        try {
          pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        } catch {
          reply(res, 400, { error: "bad request" });
          return;
        }
        if (pathname !== options.path) {
          reply(res, 404, { error: "not found" });
          return;
        }
        // Refuse obviously unsigned requests before buffering a body.
        const signature = header(req, "x-hub-signature-256");
        if (!signature || !SIGNATURE_SHAPE.test(signature.trim())) {
          reply(res, 401, { error: "invalid signature" });
          return;
        }
        const body = await readBody(req, MAX_BODY_BYTES);
        if (body === "too_large") {
          reply(res, 413, { error: "payload too large" }, { connection: "close" });
          // Stop reading eventually even if the client keeps sending.
          const timer = setTimeout(() => req.destroy(), 1000);
          timer.unref?.();
          return;
        }
        if (!verifySignature(options.secret, body, signature)) {
          reply(res, 401, { error: "invalid signature" });
          return;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(body.toString("utf8"));
        } catch {
          reply(res, 400, { error: "invalid JSON" });
          return;
        }
        const event = header(req, "x-github-event");
        if (event === "ping") {
          reply(res, 200, { ok: true });
          return;
        }
        const named = payloadRepo(payload);
        if (!eventWakesPoll(event) || named === undefined || named.toLowerCase() !== repo) {
          reply(res, 202, { ok: true, ignored: true });
          return;
        }
        const delivery = header(req, "x-github-delivery");
        if (delivery) {
          if (seenDeliveries.has(delivery)) {
            reply(res, 202, { ok: true, duplicate: true });
            return;
          }
          seenDeliveries.add(delivery);
          if (seenDeliveries.size > MAX_SEEN_DELIVERIES) {
            const oldest = seenDeliveries.values().next().value;
            if (oldest !== undefined) seenDeliveries.delete(oldest);
          }
        }
        reply(res, 202, { ok: true });
        try {
          options.onWake(`webhook ${event}`);
        } catch (error) {
          options.log?.(`wake handler failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } catch (error) {
        options.log?.(`webhook handler error: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) reply(res, 500, { error: "internal error" });
        else res.end();
      }
    })();
  };
}

export function startWebhookServer(
  config: WebhookConfig,
  secret: string,
  repo: string,
  onWake: Wake,
  log: (message: string) => void,
): Promise<Server> {
  const server = createServer(webhookHandler({ secret, repo, path: config.path, onWake, log }));
  // Bound how long a client may take to send headers and body.
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      // Errors after startup (for example a bad socket) must not crash the server process.
      server.on("error", (error: Error) => log(`webhook server error: ${error.message}`));
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    server.close(done);
    // Sockets kept alive by a proxy would otherwise hold close() open.
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    // Even if a runtime keeps a socket open, cleanup must not hang shutdown.
    const timer = setTimeout(done, 2000);
    timer.unref?.();
  });
}
