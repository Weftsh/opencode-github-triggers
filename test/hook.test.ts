import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import {
  HttpHookSender,
  classifyHookStatus,
  deliveryId,
  hookPayload,
  hookSecretFromEnv,
} from "../src/hook.ts";
import type { HookPayload } from "../src/hook.ts";
import type { JobHookConfig } from "../src/types.ts";
import { issue, pr, rule } from "./helpers.ts";

function fakeFetch(responder: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    responder(String(input), init ?? {})) as typeof fetch;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP address");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
  });
}

const payload: HookPayload = {
  version: 1,
  delivery_id: "delivery-id",
  repo: "Weftsh/mill",
  kind: "issue",
  number: 7,
  rule: "issue-building-builder",
  agent: "builder",
  label: "building",
  head_sha: "",
  url: "https://github.com/Weftsh/mill/issues/7",
};

const hookConfig: JobHookConfig = {
  url: "http://hook.test/jobs",
  tokenEnv: "FACTORY_HOOK_TOKEN",
  timeoutMs: 1000,
};

describe("hookPayload and deliveryId", () => {
  test("the issue payload has only the documented metadata fields", () => {
    const item = issue(7, ["building"], { title: "Secret issue title" });
    const result = hookPayload({ repo: "Weftsh/mill", rule: rule(), item });
    expect(result).toEqual({
      version: 1,
      delivery_id: deliveryId({
        repo: "Weftsh/mill",
        rule: "issue-building-builder",
        kind: "issue",
        number: 7,
        headSha: "",
      }),
      repo: "Weftsh/mill",
      kind: "issue",
      number: 7,
      rule: "issue-building-builder",
      agent: "builder",
      label: "building",
      head_sha: "",
      url: "https://github.com/o/r/issues/7",
    });
    expect(Object.keys(result).sort()).toEqual([
      "agent",
      "delivery_id",
      "head_sha",
      "kind",
      "label",
      "number",
      "repo",
      "rule",
      "url",
      "version",
    ]);
    const text = JSON.stringify(result);
    expect(text).not.toContain("Secret issue title");
    for (const forbidden of ["title", "body", "prompt", "labels", "diff", "log", "transcript", "secret"]) {
      expect(Object.hasOwn(result, forbidden)).toBe(false);
    }
  });

  test("pull requests carry the head commit and never the title", () => {
    const prRule = rule({ id: "pr-needs-qa-qa", on: "pull_request", label: "needs-qa", agent: "qa" });
    const item = pr(3, ["needs-qa"], { sha: "b".repeat(40), title: "PR title must not leak" });
    const result = hookPayload({ repo: "Weftsh/mill", rule: prRule, item });
    expect(result).toMatchObject({
      kind: "pull_request",
      number: 3,
      rule: "pr-needs-qa-qa",
      agent: "qa",
      label: "needs-qa",
      head_sha: "b".repeat(40),
      url: "https://github.com/o/r/pull/3",
    });
    expect(JSON.stringify(result)).not.toContain("PR title must not leak");
  });

  test("delivery ids are deterministic and distinguish repo, rule, kind, item and head SHA", () => {
    const base = { repo: "o/r", rule: "r", kind: "issue" as const, number: 1, headSha: "" };
    expect(deliveryId(base)).toBe(deliveryId({ ...base }));
    expect(deliveryId(base)).toMatch(/^[0-9a-f]{64}$/);
    const ids = new Set([
      deliveryId(base),
      deliveryId({ ...base, repo: "o/other" }),
      deliveryId({ ...base, rule: "r2" }),
      deliveryId({ ...base, kind: "pull_request" }),
      deliveryId({ ...base, number: 2 }),
      deliveryId({ ...base, headSha: "a".repeat(40) }),
    ]);
    expect(ids.size).toBe(6);
  });

  test("a pull request head change changes the delivery id", () => {
    const prRule = rule({ id: "pr-needs-qa-qa", on: "pull_request", label: "needs-qa", agent: "qa" });
    const a = hookPayload({ repo: "o/r", rule: prRule, item: pr(9, ["needs-qa"], { sha: "a".repeat(40) }) });
    const aAgain = hookPayload({ repo: "o/r", rule: prRule, item: pr(9, ["needs-qa"], { sha: "a".repeat(40) }) });
    const b = hookPayload({ repo: "o/r", rule: prRule, item: pr(9, ["needs-qa"], { sha: "b".repeat(40) }) });
    expect(a.delivery_id).toBe(aAgain.delivery_id);
    expect(a.delivery_id).not.toBe(b.delivery_id);
  });
});

describe("classifyHookStatus", () => {
  test("200, 201, 202 and 409 are accepted", () => {
    for (const status of [200, 201, 202, 409]) expect(classifyHookStatus(status)).toBe("accepted");
  });

  test("429 and 5xx are retryable; other 4xx are permanent", () => {
    for (const status of [429, 500, 502, 503, 504]) expect(classifyHookStatus(status)).toBe("retry");
    for (const status of [400, 401, 403, 404, 408, 410, 422]) expect(classifyHookStatus(status)).toBe("permanent");
  });
});

describe("hookSecretFromEnv", () => {
  test("missing, empty and whitespace-only values are rejected; a present value is returned", () => {
    expect(hookSecretFromEnv("HOOK_TOKEN", {})).toBeUndefined();
    expect(hookSecretFromEnv("HOOK_TOKEN", { HOOK_TOKEN: "" })).toBeUndefined();
    expect(hookSecretFromEnv("HOOK_TOKEN", { HOOK_TOKEN: "   " })).toBeUndefined();
    expect(hookSecretFromEnv("HOOK_TOKEN", { HOOK_TOKEN: "s3cret" })).toBe("s3cret");
  });
});

describe("HttpHookSender", () => {
  test("POSTs the JSON body with the bearer secret and parses 200/201/202/409 as accepted", async () => {
    for (const status of [200, 201, 202, 409]) {
      const sender = new HttpHookSender(hookConfig, "s3cret", fakeFetch(() => new Response(null, { status })));
      expect(await sender.send(payload)).toEqual({ outcome: "accepted", status });
    }
  });

  test("sends content-type and authorization headers over a real HTTP connection", async () => {
    let seen: { method?: string; url?: string; headers?: Record<string, string | string[] | undefined>; body?: string } = {};
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        res.writeHead(201, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    const base = await listen(server);
    try {
      const sender = new HttpHookSender({ ...hookConfig, url: `${base}/jobs` }, "top-secret");
      expect(await sender.send(payload)).toEqual({ outcome: "accepted", status: 201 });
      expect(seen.method).toBe("POST");
      expect(seen.url).toBe("/jobs");
      expect(seen.headers?.["content-type"]).toBe("application/json");
      expect(seen.headers?.authorization).toBe("Bearer top-secret");
      expect(JSON.parse(seen.body ?? "null")).toEqual(payload);
      expect(seen.body).not.toContain("top-secret");
    } finally {
      await close(server);
    }
  });

  test("builds the exact request init and never puts the secret in the body", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = fakeFetch((url, init) => {
      requests.push({ url, init });
      return new Response(null, { status: 202 });
    });
    const sender = new HttpHookSender(hookConfig, "s3cret", fetchImpl);
    await sender.send(payload);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("http://hook.test/jobs");
    expect(requests[0]!.init.method).toBe("POST");
    expect(requests[0]!.init.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer s3cret",
    });
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual(payload);
    expect(String(requests[0]!.init.body)).not.toContain("s3cret");
    expect(requests[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("other 4xx statuses are permanent", async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const sender = new HttpHookSender(hookConfig, "s3cret", fakeFetch(() => new Response(null, { status })));
      expect(await sender.send(payload)).toEqual({
        outcome: "permanent",
        status,
        detail: `hook returned HTTP ${status}`,
      });
    }
  });

  test("429 and 5xx statuses are retryable", async () => {
    for (const status of [429, 500, 502, 503]) {
      const sender = new HttpHookSender(hookConfig, "s3cret", fakeFetch(() => new Response(null, { status })));
      expect(await sender.send(payload)).toEqual({
        outcome: "retry",
        status,
        detail: `hook returned HTTP ${status}`,
      });
    }
  });

  test("network errors are retryable and do not include the secret", async () => {
    const sender = new HttpHookSender(
      hookConfig,
      "s3cret",
      fakeFetch(() => {
        throw new TypeError("fetch failed");
      }),
    );
    const result = await sender.send(payload);
    expect(result.outcome).toBe("retry");
    expect(result.status).toBeUndefined();
    expect(result.detail).toContain("fetch failed");
    expect(result.detail).not.toContain("s3cret");
  });

  test("a timed out request is aborted and retryable", async () => {
    let signal: AbortSignal | undefined;
    const sender = new HttpHookSender({ ...hookConfig, timeoutMs: 100 }, "s3cret", fakeFetch((_url, init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation timed out.", "TimeoutError")),
          { once: true },
        );
      });
    }));
    const result = await sender.send(payload);
    expect(result.outcome).toBe("retry");
    expect(result.status).toBeUndefined();
    expect(result.detail).toContain("hook request failed");
    expect(result.detail).not.toContain("s3cret");
    expect(signal?.aborted).toBe(true);
  });
});
