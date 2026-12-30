import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { MAX_BODY_BYTES, verifySignature, webhookHandler } from "../src/webhook.ts";

function sign(secret: string, body: string | Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

const SECRET = "test-webhook-secret";

describe("verifySignature", () => {
  const body = Buffer.from('{"hello":"world"}');

  test("accepts a matching GitHub signature in either case", () => {
    expect(verifySignature(SECRET, body, sign(SECRET, body))).toBe(true);
    expect(verifySignature(SECRET, body, sign(SECRET, body).toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
    expect(verifySignature(SECRET, body, `SHA256=${createHmac("sha256", SECRET).update(body).digest("hex")}`)).toBe(true);
  });

  test("rejects missing, malformed, wrong-secret and tampered signatures", () => {
    expect(verifySignature(SECRET, body, undefined)).toBe(false);
    expect(verifySignature(SECRET, body, "")).toBe(false);
    expect(verifySignature(SECRET, body, "sha1=" + "0".repeat(40))).toBe(false);
    expect(verifySignature(SECRET, body, "sha256=not-hex")).toBe(false);
    expect(verifySignature(SECRET, body, "sha256=" + "0".repeat(64))).toBe(false);
    expect(verifySignature(SECRET, body, sign("other", body))).toBe(false);
    expect(verifySignature(SECRET, Buffer.from('{"hello":"there"}'), sign(SECRET, body))).toBe(false);
    expect(verifySignature("", body, sign("", body))).toBe(false);
  });
});

describe("webhook handler", () => {
  const wakes: string[] = [];
  const logs: string[] = [];
  let server: Server;
  let base = "";

  async function listen(secret = SECRET): Promise<void> {
    server = createServer(
      webhookHandler({
        secret,
        repo: "Weftsh/mill",
        path: "/github",
        onWake: (reason) => wakes.push(reason),
        log: (message) => logs.push(message),
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP address");
    base = `http://127.0.0.1:${address.port}`;
  }

  async function post(
    path: string,
    body: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const response = await fetch(`${base}${path}`, { method: "POST", body, headers });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  }

  test("ping is acknowledged without waking a poll", async () => {
    wakes.length = 0;
    await listen();
    try {
      const body = JSON.stringify({ zen: "Keep it logically awesome.", repository: { full_name: "Weftsh/mill" } });
      const result = await post("/github", body, {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-hub-signature-256": sign(SECRET, body),
      });
      expect(result.status).toBe(200);
      expect(result.json).toEqual({ ok: true });
      expect(wakes).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a matching repository issue event wakes the poller with 202", async () => {
    wakes.length = 0;
    await listen();
    try {
      const body = JSON.stringify({ action: "labeled", repository: { full_name: "Weftsh/mill" }, issue: { number: 3 } });
      const result = await post("/github", body, {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-hub-signature-256": sign(SECRET, body),
      });
      expect(result.status).toBe(202);
      expect(result.json).toEqual({ ok: true });
      expect(wakes).toEqual(["webhook issues"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("pull_request events also wake the poller, repository match is case-insensitive", async () => {
    wakes.length = 0;
    await listen();
    try {
      const body = JSON.stringify({ action: "synchronize", repository: { full_name: "weftsh/MILL" } });
      const result = await post("/github", body, {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(SECRET, body),
      });
      expect(result.status).toBe(202);
      expect(wakes).toEqual(["webhook pull_request"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("other repositories and unrelated events are acknowledged and ignored", async () => {
    wakes.length = 0;
    await listen();
    try {
      const otherRepo = JSON.stringify({ repository: { full_name: "someone/else" } });
      expect(
        (
          await post("/github", otherRepo, {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": sign(SECRET, otherRepo),
          })
        ).json,
      ).toEqual({ ok: true, ignored: true });

      const push = JSON.stringify({ repository: { full_name: "Weftsh/mill" } });
      expect(
        (
          await post("/github", push, {
            "content-type": "application/json",
            "x-github-event": "push",
            "x-hub-signature-256": sign(SECRET, push),
          })
        ).json,
      ).toEqual({ ok: true, ignored: true });

      expect(wakes).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("missing or wrong signatures get 401 and never wake the poller", async () => {
    wakes.length = 0;
    await listen();
    try {
      const body = JSON.stringify({ repository: { full_name: "Weftsh/mill" } });
      const missing = await post("/github", body, { "x-github-event": "issues" });
      expect(missing.status).toBe(401);
      const wrong = await post("/github", body, {
        "x-github-event": "issues",
        "x-hub-signature-256": sign("wrong-secret", body),
      });
      expect(wrong.status).toBe(401);
      expect(wakes).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("wrong method and wrong path are refused", async () => {
    await listen();
    try {
      const get = await fetch(`${base}/github`, { method: "GET" });
      expect(get.status).toBe(405);
      expect(get.headers.get("allow")).toBe("POST");

      const body = "{}";
      const wrongPath = await post("/other", body, {
        "x-github-event": "ping",
        "x-hub-signature-256": sign(SECRET, body),
      });
      expect(wrongPath.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("invalid JSON with a valid signature gets 400", async () => {
    wakes.length = 0;
    await listen();
    try {
      const body = "{not json";
      const result = await post("/github", body, {
        "x-github-event": "issues",
        "x-hub-signature-256": sign(SECRET, body),
      });
      expect(result.status).toBe(400);
      expect(wakes).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("an oversized body is refused with 413", async () => {
    wakes.length = 0;
    await listen();
    try {
      const body = "x".repeat(MAX_BODY_BYTES + 1);
      const response = await fetch(`${base}/github`, {
        method: "POST",
        body,
        headers: { "x-github-event": "issues", "x-hub-signature-256": sign(SECRET, body) },
      }).catch(() => undefined);
      // The server may destroy the socket before the client finishes writing, so either 413 or a dropped request is acceptable.
      if (response) {
        expect(response.status).toBe(413);
      }
      expect(wakes).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
