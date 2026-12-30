import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { MAX_BODY_BYTES, closeServer, startWebhookServer, verifySignature, webhookHandler } from "../src/webhook.ts";

const SECRET = "test-webhook-secret";

function sign(secret: string, body: string | Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function signedHeaders(
  secret: string,
  event: string,
  body: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-github-event": event,
    "x-hub-signature-256": sign(secret, body),
    ...extra,
  };
}

interface PostResult {
  status: number;
  json: Record<string, unknown>;
}

async function post(
  base: string,
  path: string,
  body: string,
  headers: Record<string, string>,
): Promise<PostResult> {
  const response = await fetch(`${base}${path}`, { method: "POST", body, headers });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected a TCP address"));
        return;
      }
      resolve(address.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

interface Fixture {
  base: string;
  port: number;
  wakes: string[];
  logs: string[];
  waitForWake: (count?: number) => Promise<void>;
}

interface FixtureOptions {
  secret?: string;
  repo?: string;
  path?: string;
  onWake?: (reason: string) => void;
}

async function withServer(
  options: FixtureOptions,
  run: (fixture: Fixture) => Promise<void> | void,
): Promise<void> {
  const wakes: string[] = [];
  const logs: string[] = [];
  const waiters: Array<() => boolean> = [];

  const notifyWaiters = () => {
    for (let index = waiters.length - 1; index >= 0; index--) {
      if (waiters[index]!()) waiters.splice(index, 1);
    }
  };

  const waitForWake = (count = 1): Promise<void> =>
    wakes.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waiters.push(() => {
            if (wakes.length < count) return false;
            resolve();
            return true;
          });
        });

  const onWake = (reason: string) => {
    wakes.push(reason);
    notifyWaiters();
    options.onWake?.(reason);
  };

  const server = createServer(
    webhookHandler({
      secret: options.secret ?? SECRET,
      repo: options.repo ?? "Weftsh/mill",
      path: options.path ?? "/github",
      onWake,
      log: (message) => {
        logs.push(message);
      },
    }),
  );

  let listening = false;
  try {
    const port = await listen(server);
    listening = true;
    await run({
      base: `http://127.0.0.1:${port}`,
      port,
      wakes,
      logs,
      waitForWake,
    });
  } finally {
    if (listening) await closeServer(server);
  }
}

async function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let data = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(data);
    };
    socket.setTimeout(2000, () => finish(new Error("raw request timed out")));
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
    });
    socket.on("end", () => finish());
    socket.on("error", (error) => finish(error));
  });
}

function parseRawResponse(raw: string): PostResult {
  const separator = raw.indexOf("\r\n\r\n");
  if (separator === -1) throw new Error(`malformed HTTP response: ${raw}`);
  const head = raw.slice(0, separator);
  const body = raw.slice(separator + 4);
  const statusLine = head.split("\r\n")[0] ?? "";
  const match = /^HTTP\/\d(?:\.\d)? (\d{3})\b/.exec(statusLine);
  if (!match?.[1]) throw new Error(`missing status line: ${raw}`);
  return { status: Number(match[1]), json: JSON.parse(body) as Record<string, unknown> };
}

describe("verifySignature", () => {
  const body = Buffer.from('{"hello":"world"}');
  const digest = createHmac("sha256", SECRET).update(body).digest("hex");

  test("accepts a matching signature with lower or upper hex and prefix", () => {
    expect(verifySignature(SECRET, body, sign(SECRET, body))).toBe(true);
    expect(verifySignature(SECRET, body, `sha256=${digest}`)).toBe(true);
    expect(verifySignature(SECRET, body, `sha256=${digest.toUpperCase()}`)).toBe(true);
    expect(verifySignature(SECRET, body, `SHA256=${digest}`)).toBe(true);
    expect(verifySignature(SECRET, body, `SHA256=${digest.toUpperCase()}`)).toBe(true);
    expect(verifySignature(SECRET, body, `  sha256=${digest}  `)).toBe(true);
  });

  test("rejects missing, empty, malformed, wrong-secret and tampered signatures", () => {
    expect(verifySignature(SECRET, body, undefined)).toBe(false);
    expect(verifySignature(SECRET, body, "")).toBe(false);
    expect(verifySignature(SECRET, body, "   ")).toBe(false);
    expect(verifySignature(SECRET, body, `sha1=${"0".repeat(40)}`)).toBe(false);
    expect(verifySignature(SECRET, body, "sha256=not-hex")).toBe(false);
    expect(verifySignature(SECRET, body, `sha256=${"z".repeat(64)}`)).toBe(false);
    expect(verifySignature(SECRET, body, `sha256=${"0".repeat(64)}`)).toBe(false);
    expect(verifySignature(SECRET, body, `sha256=${digest.slice(0, 63)}`)).toBe(false);
    expect(verifySignature(SECRET, body, sign("other-secret", body))).toBe(false);
    expect(verifySignature(SECRET, Buffer.from('{"hello":"there"}'), `sha256=${digest}`)).toBe(false);
    expect(verifySignature(SECRET, body, sign("", body))).toBe(false);
    expect(verifySignature("", body, sign("", body))).toBe(false);
  });
});

describe("webhook handler", () => {
  test("ping is acknowledged with 200 and does not wake", async () => {
    await withServer({}, async ({ base, wakes, logs }) => {
      const body = JSON.stringify({ zen: "Keep it logically awesome.", repository: { full_name: "Weftsh/mill" } });
      const result = await post(base, "/github", body, signedHeaders(SECRET, "ping", body));
      expect(result).toEqual({ status: 200, json: { ok: true } });
      expect(wakes).toEqual([]);
      expect(logs).toEqual([]);
    });
  });

  test("a matching repository issues event wakes with webhook issues", async () => {
    await withServer({}, async ({ base, wakes, waitForWake }) => {
      const body = JSON.stringify({ action: "labeled", repository: { full_name: "Weftsh/mill" }, issue: { number: 3 } });
      const result = await post(base, "/github", body, signedHeaders(SECRET, "issues", body));
      expect(result).toEqual({ status: 202, json: { ok: true } });
      await waitForWake();
      expect(wakes).toEqual(["webhook issues"]);
    });
  });

  test("a matching pull_request event wakes and repository matching is case-insensitive", async () => {
    await withServer({ repo: "Weftsh/Mill" }, async ({ base, wakes, waitForWake }) => {
      const body = JSON.stringify({ action: "synchronize", repository: { full_name: "weftsh/MILL" } });
      const result = await post(base, "/github", body, signedHeaders(SECRET, "pull_request", body));
      expect(result).toEqual({ status: 202, json: { ok: true } });
      await waitForWake();
      expect(wakes).toEqual(["webhook pull_request"]);
    });
  });

  test("other repositories, unrelated events and bad repository shapes are ignored", async () => {
    await withServer({}, async ({ base, wakes, logs }) => {
      const cases: Array<{ event: string; payload: unknown }> = [
        { event: "issues", payload: { repository: { full_name: "someone/else" } } },
        { event: "push", payload: { repository: { full_name: "Weftsh/mill" } } },
        { event: "issues", payload: {} },
        { event: "issues", payload: { repository: "Weftsh/mill" } },
        { event: "issues", payload: { repository: { full_name: 42 } } },
        { event: "issues", payload: null },
        { event: "issues", payload: [] },
      ];

      for (const { event, payload } of cases) {
        const body = JSON.stringify(payload);
        const result = await post(base, "/github", body, signedHeaders(SECRET, event, body));
        expect(result).toEqual({ status: 202, json: { ok: true, ignored: true } });
      }

      expect(wakes).toEqual([]);
      expect(logs).toEqual([]);
    });
  });

  test("missing, malformed and wrong signatures get 401 without waking", async () => {
    await withServer({}, async ({ base, wakes, logs }) => {
      const body = JSON.stringify({ action: "opened", repository: { full_name: "Weftsh/mill" }, issue: { number: 7 } });
      const baseHeaders = { "content-type": "application/json", "x-github-event": "issues" };

      const missing = await post(base, "/github", body, baseHeaders);
      expect(missing).toEqual({ status: 401, json: { error: "invalid signature" } });

      const malformed = await post(base, "/github", body, { ...baseHeaders, "x-hub-signature-256": "sha256=xyz" });
      expect(malformed).toEqual({ status: 401, json: { error: "invalid signature" } });

      const wrongPrefix = await post(base, "/github", body, {
        ...baseHeaders,
        "x-hub-signature-256": `sha1=${"0".repeat(40)}`,
      });
      expect(wrongPrefix).toEqual({ status: 401, json: { error: "invalid signature" } });

      const empty = await post(base, "/github", body, { ...baseHeaders, "x-hub-signature-256": "" });
      expect(empty).toEqual({ status: 401, json: { error: "invalid signature" } });

      const wrong = await post(base, "/github", body, {
        ...baseHeaders,
        "x-hub-signature-256": sign("wrong-secret", body),
      });
      expect(wrong).toEqual({ status: 401, json: { error: "invalid signature" } });

      const zero = await post(base, "/github", body, {
        ...baseHeaders,
        "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      });
      expect(zero).toEqual({ status: 401, json: { error: "invalid signature" } });

      expect(wakes).toEqual([]);
      expect(logs).toEqual([]);
    });
  });

  test("a missing signature is rejected before the body is read or its size checked", async () => {
    await withServer({}, async ({ port, wakes, logs }) => {
      const raw = await rawRequest(
        port,
        [
          "POST /github HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Connection: close",
          "x-github-event: issues",
          `Content-Length: ${MAX_BODY_BYTES + 1}`,
          "",
          "",
        ].join("\r\n"),
      );
      expect(parseRawResponse(raw)).toEqual({ status: 401, json: { error: "invalid signature" } });
      expect(wakes).toEqual([]);
      expect(logs).toEqual([]);
    });
  });

  test("wrong method gets 405 with allow POST and wrong path gets 404", async () => {
    await withServer({}, async ({ base, wakes }) => {
      const get = await fetch(`${base}/github`, { method: "GET" });
      expect(get.status).toBe(405);
      expect(get.headers.get("allow")).toBe("POST");
      expect(await get.json()).toEqual({ error: "method not allowed" });

      const body = JSON.stringify({ action: "opened", repository: { full_name: "Weftsh/mill" } });
      const wrongPath = await post(base, "/other", body, signedHeaders(SECRET, "issues", body));
      expect(wrongPath).toEqual({ status: 404, json: { error: "not found" } });

      expect(wakes).toEqual([]);
    });
  });

  test("a malformed request URL gets 400", async () => {
    await withServer({}, async ({ port, wakes }) => {
      const raw = await rawRequest(
        port,
        [
          "POST http://[ HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Connection: close",
          "Content-Length: 0",
          "",
          "",
        ].join("\r\n"),
      );
      expect(parseRawResponse(raw)).toEqual({ status: 400, json: { error: "bad request" } });
      expect(wakes).toEqual([]);
    });
  });

  test("invalid JSON with a valid signature gets 400 without waking", async () => {
    await withServer({}, async ({ base, wakes }) => {
      const body = "{not json";
      const result = await post(base, "/github", body, signedHeaders(SECRET, "issues", body));
      expect(result).toEqual({ status: 400, json: { error: "invalid JSON" } });
      expect(wakes).toEqual([]);
    });
  });

  test("a repeated delivery id is acknowledged and wakes again", async () => {
    await withServer({}, async ({ base, wakes, waitForWake }) => {
      const issuesBody = JSON.stringify({
        action: "labeled",
        repository: { full_name: "Weftsh/mill" },
        issue: { number: 1 },
      });
      const prBody = JSON.stringify({
        action: "opened",
        repository: { full_name: "Weftsh/mill" },
        pull_request: { number: 2 },
      });

      const first = await post(
        base,
        "/github",
        issuesBody,
        signedHeaders(SECRET, "issues", issuesBody, { "x-github-delivery": "delivery-1" }),
      );
      expect(first).toEqual({ status: 202, json: { ok: true } });
      await waitForWake(1);

      const repeated = await post(
        base,
        "/github",
        issuesBody,
        signedHeaders(SECRET, "issues", issuesBody, { "x-github-delivery": "delivery-1" }),
      );
      expect(repeated).toEqual({ status: 202, json: { ok: true } });
      await waitForWake(2);
      expect(wakes).toEqual(["webhook issues", "webhook issues"]);

      const different = await post(
        base,
        "/github",
        prBody,
        signedHeaders(SECRET, "pull_request", prBody, { "x-github-delivery": "delivery-2" }),
      );
      expect(different).toEqual({ status: 202, json: { ok: true } });
      await waitForWake(3);
      expect(wakes).toEqual(["webhook issues", "webhook issues", "webhook pull_request"]);

      for (const expectedCount of [4, 5]) {
        const replay = await post(base, "/github", issuesBody, signedHeaders(SECRET, "issues", issuesBody));
        expect(replay).toEqual({ status: 202, json: { ok: true } });
        await waitForWake(expectedCount);
      }
      expect(wakes).toEqual([
        "webhook issues",
        "webhook issues",
        "webhook pull_request",
        "webhook issues",
        "webhook issues",
      ]);
    });
  });

  test("a throwing onWake is caught and logged while the response is still 202", async () => {
    await withServer(
      {
        onWake: () => {
          throw new Error("wake exploded");
        },
      },
      async ({ base, wakes, logs, waitForWake }) => {
        const body = JSON.stringify({ action: "opened", repository: { full_name: "Weftsh/mill" } });
        const result = await post(base, "/github", body, signedHeaders(SECRET, "issues", body));
        expect(result).toEqual({ status: 202, json: { ok: true } });
        await waitForWake();
        expect(wakes).toEqual(["webhook issues"]);
        expect(logs).toEqual(["wake handler failed: wake exploded"]);

        const pingBody = JSON.stringify({ zen: "still alive" });
        const ping = await post(base, "/github", pingBody, signedHeaders(SECRET, "ping", pingBody));
        expect(ping).toEqual({ status: 200, json: { ok: true } });
      },
    );
  });

  test("a body of exactly MAX_BODY_BYTES is accepted and wakes", async () => {
    await withServer({}, async ({ base, wakes, waitForWake }) => {
      const prefix = '{"repository":{"full_name":"Weftsh/mill"},"padding":"';
      const suffix = '"}';
      const padding = "a".repeat(MAX_BODY_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
      const body = `${prefix}${padding}${suffix}`;
      expect(Buffer.byteLength(body)).toBe(MAX_BODY_BYTES);

      const result = await post(base, "/github", body, signedHeaders(SECRET, "issues", body));
      expect(result).toEqual({ status: 202, json: { ok: true } });
      await waitForWake();
      expect(wakes).toEqual(["webhook issues"]);
    });
  });

  test("a body over MAX_BODY_BYTES gets 413, does not wake, and leaves the server healthy", async () => {
    await withServer({}, async ({ base, wakes }) => {
      const body = "x".repeat(MAX_BODY_BYTES + 1);
      const response = await fetch(`${base}/github`, {
        method: "POST",
        body,
        headers: signedHeaders(SECRET, "issues", body),
      });
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "payload too large" });
      expect(wakes).toEqual([]);

      const pingBody = JSON.stringify({ zen: "still alive" });
      const ping = await post(base, "/github", pingBody, signedHeaders(SECRET, "ping", pingBody));
      expect(ping).toEqual({ status: 200, json: { ok: true } });
    });
  });
});

describe("webhook server lifecycle", () => {
  test("startWebhookServer rejects when the port is already in use", async () => {
    const blocker = createServer((_req, res) => res.end());
    let blockerListening = false;
    let unexpectedServer: Server | undefined;

    try {
      const port = await listen(blocker);
      blockerListening = true;

      let failure: unknown;
      try {
        unexpectedServer = await startWebhookServer(
          { port, host: "127.0.0.1", path: "/github", secretEnv: "WEBHOOK_SECRET" },
          SECRET,
          "Weftsh/mill",
          () => {},
          () => {},
        );
      } catch (error) {
        failure = error;
      }

      expect(unexpectedServer).toBeUndefined();
      expect(failure).toBeInstanceOf(Error);
      expect((failure as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
    } finally {
      if (unexpectedServer) await closeServer(unexpectedServer);
      if (blockerListening) await closeServer(blocker);
    }
  });

  test("closeServer resolves promptly when a keep-alive client socket was used", async () => {
    const wakes: string[] = [];
    const server = createServer(
      webhookHandler({
        secret: SECRET,
        repo: "Weftsh/mill",
        path: "/github",
        onWake: (reason) => wakes.push(reason),
        log: () => {},
      }),
    );

    let listening = false;
    let closed = false;
    try {
      const port = await listen(server);
      listening = true;

      const body = JSON.stringify({ zen: "Keep it logically awesome." });
      const response = await fetch(`http://127.0.0.1:${port}/github`, {
        method: "POST",
        body,
        headers: signedHeaders(SECRET, "ping", body),
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(wakes).toEqual([]);

      const started = performance.now();
      await closeServer(server);
      closed = true;
      expect(performance.now() - started).toBeLessThan(1500);
    } finally {
      if (listening && !closed) await closeServer(server);
    }
  });
});
