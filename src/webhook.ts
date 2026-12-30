import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WebhookConfig } from "./types.ts";

export const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** GitHub signs the raw request body with HMAC-SHA256 and sends "sha256=<hex>". */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  if (!secret) return false;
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

function reply(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too_large"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        resolve("too_large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (!done) reject(error);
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
  return (req, res) => {
    void (async () => {
      try {
        if (req.method !== "POST") {
          res.setHeader("allow", "POST");
          reply(res, 405, { error: "method not allowed" });
          return;
        }
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (pathname !== options.path) {
          reply(res, 404, { error: "not found" });
          return;
        }
        const body = await readBody(req, MAX_BODY_BYTES);
        if (body === "too_large") {
          reply(res, 413, { error: "payload too large" });
          req.destroy();
          return;
        }
        const signature = req.headers["x-hub-signature-256"];
        if (!verifySignature(options.secret, body, Array.isArray(signature) ? signature[0] : signature)) {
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
        const event = typeof req.headers["x-github-event"] === "string" ? req.headers["x-github-event"] : undefined;
        if (event === "ping") {
          reply(res, 200, { ok: true });
          return;
        }
        const named = payloadRepo(payload);
        if (!eventWakesPoll(event) || named === undefined || named.toLowerCase() !== repo) {
          reply(res, 202, { ok: true, ignored: true });
          return;
        }
        reply(res, 202, { ok: true });
        options.onWake(`webhook ${event}`);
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
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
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
