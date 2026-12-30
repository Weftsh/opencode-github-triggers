import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type LogLevel } from "../src/engine.ts";
import { HttpHookSender, hookPayload, type HookPayload, type HookResult, type HookSender } from "../src/hook.ts";
import plugin from "../src/index.ts";
import { webhookHandler } from "../src/webhook.ts";
import type { Item, State } from "../src/types.ts";
import { config, issue, pr, rule } from "./helpers.ts";

class MemoryStore {
  saved: State[] = [];
  constructor(public state: State | undefined) {}
  async load(): Promise<State | undefined> {
    return this.state === undefined ? undefined : structuredClone(this.state);
  }
  async save(state: State): Promise<void> {
    this.saved.push(structuredClone(state));
    this.state = structuredClone(state);
  }
}

function hookHarness(
  over: {
    items?: Item[];
    state?: State;
    config?: Record<string, unknown>;
    send?: (payload: HookPayload, attempt: number) => HookResult | Promise<HookResult>;
    sender?: HookSender;
    runnerSpy?: boolean;
  } = {},
) {
  const logs: Array<{ level: LogLevel; message: string }> = [];
  const sent: HookPayload[] = [];
  const github = { items: over.items ?? [] };
  let githubCalls = 0;
  let runnerCalls = 0;
  let attempts = 0;
  const store = new MemoryStore(over.state);
  const sender: HookSender = {
    async send(payload) {
      sent.push(structuredClone(payload));
      attempts++;
      if (over.sender) return over.sender.send(payload);
      if (over.send) return over.send(payload, attempts);
      return { outcome: "accepted", status: 202 };
    },
  };
  const runner = {
    async isRunning() {
      runnerCalls++;
      return false;
    },
    async start() {
      runnerCalls++;
      throw new Error("runner must not be called in job hook mode");
    },
  };
  const engine = new Engine({
    config: config({
      poll: false,
      existing: "trigger",
      maxConcurrent: 2,
      jobHook: { url: "http://hook.test/jobs", tokenEnv: "TEST_HOOK_TOKEN", timeoutMs: 1000 },
      ...over.config,
    }),
    github: {
      async listOpenItems() {
        githubCalls++;
        return structuredClone(github.items);
      },
    },
    store,
    ...(over.runnerSpy ? { runner } : {}),
    hook: sender,
    now: () => 1234,
    log: (level, message) => logs.push({ level, message }),
  });
  return {
    engine,
    store,
    logs,
    sent,
    github,
    get githubCalls() {
      return githubCalls;
    },
    get runnerCalls() {
      return runnerCalls;
    },
  };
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

async function waitFor(check: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeCtx(directory: string, options: Record<string, unknown>) {
  const forbidden: string[] = [];
  const storage = new Map<string, unknown>();
  const touch = (name: string) => {
    forbidden.push(name);
    throw new Error(`${name} must not be called in job hook mode`);
  };
  const ctx = {
    location: { directory, project: { id: "proj", canonical: directory } },
    options,
    storage: {
      async get(key: string) {
        return storage.get(key);
      },
      async set(key: string, value: unknown) {
        storage.set(key, value);
      },
    },
    agent: { list: async () => touch("agent.list") },
    session: {
      get: async () => touch("session.get"),
      create: async () => touch("session.create"),
      prompt: async () => touch("session.prompt"),
    },
    worktree: {
      list: async () => touch("worktree.list"),
      create: async () => touch("worktree.create"),
    },
  };
  return { ctx, forbidden, storage };
}

const key = "issue-building-builder/issue/5";

describe("Engine job hook mode", () => {
  test("200, 201, 202 and 409 record queued metadata without sessions or worktrees", async () => {
    for (const status of [200, 201, 202, 409]) {
      const item = issue(5, ["building"]);
      const expected = hookPayload({ repo: "o/r", rule: rule(), item });
      const h = hookHarness({
        items: [item],
        runnerSpy: true,
        send: () => ({ outcome: "accepted", status }),
      });
      await h.engine.start();
      await h.engine.stop();
      expect(h.sent).toEqual([expected]);
      expect(h.store.state!.runs[key]).toEqual({
        rule: "issue-building-builder",
        kind: "issue",
        number: 5,
        agent: "builder",
        sha: "",
        deliveryId: expected.delivery_id,
        status: "queued",
        hookStatus: status,
        at: 1234,
      });
      const record = h.store.state!.runs[key]!;
      expect(record.sessionID).toBeUndefined();
      expect(record.directory).toBeUndefined();
      expect(h.runnerCalls).toBe(0);
      expect(h.logs.some((l) => l.level === "info" && l.message.includes("queued builder for issue #5"))).toBe(true);
    }
  });

  test("a permanent 4xx failure is recorded failed and not retried until the label changes", async () => {
    const item = issue(5, ["building"]);
    const expected = hookPayload({ repo: "o/r", rule: rule(), item });
    const h = hookHarness({
      items: [item],
      runnerSpy: true,
      send: () => ({ outcome: "permanent", status: 400, detail: "hook returned HTTP 400" }),
    });
    await h.engine.start();
    expect(h.store.state!.runs[key]).toEqual({
      rule: "issue-building-builder",
      kind: "issue",
      number: 5,
      agent: "builder",
      sha: "",
      deliveryId: expected.delivery_id,
      status: "failed",
      hookStatus: 400,
      hookError: "hook returned HTTP 400",
      at: 1234,
    });
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("not retrying"))).toBe(true);

    await h.engine.poll("second");
    expect(h.sent).toHaveLength(1);

    h.github.items = [issue(5, ["bug"])];
    await h.engine.poll("removed");
    expect(h.store.state!.runs).toEqual({});

    h.github.items = [item];
    await h.engine.poll("re-added");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.delivery_id).toBe(expected.delivery_id);
    expect(h.runnerCalls).toBe(0);
    await h.engine.stop();
  });

  test("500, 429, network error and timeout retry on the next poll with the same delivery_id", async () => {
    const cases: Array<{
      name: string;
      timeoutMs: number;
      first: (signal: AbortSignal | null | undefined) => Response | Promise<Response>;
      status?: number;
    }> = [
      { name: "500", timeoutMs: 1000, status: 500, first: () => new Response(null, { status: 500 }) },
      { name: "429", timeoutMs: 1000, status: 429, first: () => new Response(null, { status: 429 }) },
      {
        name: "network error",
        timeoutMs: 1000,
        first: () => {
          throw new TypeError("fetch failed");
        },
      },
      {
        name: "timeout",
        timeoutMs: 100,
        first: (signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("The operation timed out.", "TimeoutError")),
              { once: true },
            );
          }),
      },
    ];

    for (const c of cases) {
      let call = 0;
      const requests: Array<{ init: RequestInit; body: HookPayload }> = [];
      const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
        call++;
        const body = JSON.parse(String(init?.body)) as HookPayload;
        requests.push({ init: init ?? {}, body });
        expect(String(url)).toBe("http://hook.test/jobs");
        expect(init?.method).toBe("POST");
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer hook-secret");
        expect((init?.headers as Record<string, string>)["content-type"]).toBe("application/json");
        if (call === 1) return c.first(init?.signal);
        return new Response(null, { status: 202 });
      }) as typeof fetch;
      const sender = new HttpHookSender(
        { url: "http://hook.test/jobs", tokenEnv: "TEST_HOOK_TOKEN", timeoutMs: c.timeoutMs },
        "hook-secret",
        fetchImpl,
      );
      const item = issue(5, ["building"]);
      const expected = hookPayload({ repo: "o/r", rule: rule(), item });
      const h = hookHarness({
        items: [item],
        runnerSpy: true,
        sender,
        config: {
          jobHook: { url: "http://hook.test/jobs", tokenEnv: "TEST_HOOK_TOKEN", timeoutMs: c.timeoutMs },
        },
      });

      await h.engine.start();
      expect(call).toBe(1);
      const retrying = h.store.state!.runs[key]!;
      expect(retrying).toMatchObject({
        status: "retrying",
        deliveryId: expected.delivery_id,
        rule: "issue-building-builder",
        kind: "issue",
        number: 5,
        agent: "builder",
        sha: "",
        at: 1234,
      });
      expect(retrying.hookStatus).toBe(c.status);
      expect(retrying.hookError).toBeDefined();
      expect(retrying.sessionID).toBeUndefined();
      expect(retrying.directory).toBeUndefined();
      expect(h.logs.some((l) => l.level === "warn" && l.message.includes("will be retried"))).toBe(true);

      await h.engine.poll("retry");
      expect(call).toBe(2);
      expect(h.store.state!.runs[key]).toMatchObject({
        status: "queued",
        hookStatus: 202,
        deliveryId: expected.delivery_id,
      });
      expect(requests).toHaveLength(2);
      expect(requests[0]!.body).toEqual(expected);
      expect(requests[1]!.body).toEqual(expected);
      expect(requests[0]!.body.delivery_id).toBe(requests[1]!.body.delivery_id);
      expect(h.sent).toHaveLength(2);
      expect(h.sent[1]!.delivery_id).toBe(h.sent[0]!.delivery_id);
      expect(Object.keys(h.store.state!.runs)).toEqual([key]);
      expect(h.runnerCalls).toBe(0);
      await h.engine.stop();
    }
  });

  test("queued and retrying hook records survive strict state reload", async () => {
    const item = issue(5, ["building"]);
    const expected = hookPayload({ repo: "o/r", rule: rule(), item });
    const queuedState: State = {
      version: 1,
      initialized: true,
      runs: {
        [key]: {
          rule: "issue-building-builder",
          kind: "issue",
          number: 5,
          agent: "builder",
          sha: "",
          deliveryId: expected.delivery_id,
          status: "queued",
          hookStatus: 202,
          at: 1,
        },
      },
    };
    const queued = hookHarness({ items: [item], state: queuedState, runnerSpy: true });
    await queued.engine.start();
    expect(queued.sent).toEqual([]);
    expect(queued.store.state!.runs[key]).toMatchObject({ status: "queued", deliveryId: expected.delivery_id });
    expect(queued.logs.some((l) => l.message.includes("unrecognised format"))).toBe(false);
    await queued.engine.stop();

    const retryingState: State = structuredClone(queuedState);
    retryingState.runs[key] = {
      ...retryingState.runs[key]!,
      status: "retrying",
      hookStatus: 500,
      hookError: "hook returned HTTP 500",
    };
    const retrying = hookHarness({
      items: [item],
      state: retryingState,
      runnerSpy: true,
      send: () => ({ outcome: "accepted", status: 202 }),
    });
    await retrying.engine.start();
    expect(retrying.sent).toHaveLength(1);
    expect(retrying.sent[0]!.delivery_id).toBe(expected.delivery_id);
    expect(retrying.store.state!.runs[key]).toMatchObject({
      status: "queued",
      hookStatus: 202,
      deliveryId: expected.delivery_id,
    });
    expect(retrying.logs.some((l) => l.message.includes("unrecognised format"))).toBe(false);
    await retrying.engine.stop();
  });

  test("stop label blocks fresh hook deliveries until removed", async () => {
    const h = hookHarness({
      items: [issue(5, ["building"]), issue(9, ["stop-all"])],
      runnerSpy: true,
    });
    await h.engine.start();
    expect(h.sent).toEqual([]);
    expect(h.store.state!.initialized).toBe(true);
    expect(h.store.state!.runs).toEqual({});

    h.github.items = [issue(5, ["building"])];
    await h.engine.poll("released");
    expect(h.sent).toHaveLength(1);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "queued" });
    await h.engine.stop();
  });

  test("stop label pauses pending retries without losing them", async () => {
    let allow = false;
    const h = hookHarness({
      items: [issue(5, ["building"])],
      runnerSpy: true,
      send: () =>
        allow ? { outcome: "accepted", status: 202 } : { outcome: "retry", status: 500, detail: "hook returned HTTP 500" },
    });
    await h.engine.start();
    expect(h.sent).toHaveLength(1);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "retrying" });

    h.github.items = [issue(5, ["building"]), issue(9, ["stop-all"])];
    await h.engine.poll("stop");
    expect(h.sent).toHaveLength(1);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "retrying" });

    h.github.items = [issue(5, ["building"])];
    allow = true;
    await h.engine.poll("release");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.delivery_id).toBe(h.sent[0]!.delivery_id);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "queued", hookStatus: 202 });
    await h.engine.stop();
  });

  test("existing: ignore adopts matching items without calling the hook", async () => {
    const h = hookHarness({ items: [issue(5, ["building"])], config: { existing: "ignore" } });
    await h.engine.start();
    expect(h.sent).toEqual([]);
    expect(h.store.state!.initialized).toBe(true);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "skipped", at: 1234 });

    await h.engine.poll("still matching");
    expect(h.sent).toEqual([]);

    h.github.items = [issue(5, ["building"]), issue(6, ["building"])];
    await h.engine.poll("new match");
    expect(h.sent.map((p) => p.number)).toEqual([6]);
    await h.engine.stop();
  });

  test("pull request new head re-arms after a queued hook with a new delivery_id", async () => {
    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    const prRule = { on: "pull_request", label: "needs-qa", agent: "qa" };
    const h = hookHarness({
      items: [pr(8, ["needs-qa"], { sha: shaA })],
      runnerSpy: true,
      config: { rules: [prRule], maxConcurrent: 2 },
    });
    await h.engine.start();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      kind: "pull_request",
      number: 8,
      rule: "pr-needs-qa-qa",
      agent: "qa",
      label: "needs-qa",
      head_sha: shaA,
    });
    const idA = h.sent[0]!.delivery_id;
    const recordKey = "pr-needs-qa-qa/pull_request/8";
    expect(h.store.state!.runs[recordKey]).toMatchObject({ status: "queued", sha: shaA, deliveryId: idA });

    await h.engine.poll("same head");
    expect(h.sent).toHaveLength(1);

    h.github.items = [pr(8, ["needs-qa"], { sha: shaB })];
    await h.engine.poll("new head");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.head_sha).toBe(shaB);
    expect(h.sent[1]!.delivery_id).not.toBe(idA);
    expect(h.store.state!.runs[recordKey]).toMatchObject({
      status: "queued",
      sha: shaB,
      deliveryId: h.sent[1]!.delivery_id,
    });
    await h.engine.stop();
  });

  test("issue re-arm after label removal, close and reopen delivers again", async () => {
    const h = hookHarness({ items: [issue(5, ["building"])], runnerSpy: true });
    await h.engine.start();
    expect(h.sent).toHaveLength(1);

    h.github.items = [issue(5, ["bug"])];
    await h.engine.poll("removed");
    expect(h.store.state!.runs).toEqual({});

    h.github.items = [issue(5, ["building"])];
    await h.engine.poll("re-added");
    expect(h.sent).toHaveLength(2);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "queued" });

    h.github.items = [];
    await h.engine.poll("closed");
    expect(h.store.state!.runs).toEqual({});

    h.github.items = [issue(5, ["building"])];
    await h.engine.poll("reopened");
    expect(h.sent).toHaveLength(3);
    expect(h.store.state!.runs[key]).toMatchObject({ status: "queued" });
    expect(h.runnerCalls).toBe(0);
    await h.engine.stop();
  });

  test("a webhook wake only polls GitHub and cannot bypass the job hook", async () => {
    const h = hookHarness({ items: [], runnerSpy: true, config: { existing: "trigger", maxConcurrent: 2 } });
    await h.engine.start();
    const pollsAfterStart = h.githubCalls;
    expect(h.sent).toEqual([]);
    const wakes: string[] = [];
    const server = createServer(
      webhookHandler({
        secret: "whsec",
        repo: "o/r",
        path: "/github",
        onWake: (reason) => {
          wakes.push(reason);
          h.engine.wake(reason);
        },
        log: () => {},
      }),
    );
    const base = await listen(server);
    try {
      const post = async (body: string) => {
        const response = await fetch(`${base}/github`, {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": `sha256=${createHmac("sha256", "whsec").update(body).digest("hex")}`,
          },
        });
        return response.status;
      };

      // The webhook claims issue 99 matched, but GitHub still returns no open items.
      const body = JSON.stringify({ action: "labeled", repository: { full_name: "o/r" }, issue: { number: 99 } });
      expect(await post(body)).toBe(202);
      await waitFor(
        () => wakes.length === 1 && h.logs.some((l) => l.message.includes("poll (webhook issues): plan starts=0")),
        "first webhook poll",
      );
      expect(h.githubCalls).toBe(pollsAfterStart + 1);
      expect(h.sent).toEqual([]);

      // Now the poll finds a real match; the payload comes from GitHub, not from the webhook body.
      h.github.items = [issue(5, ["building"], { title: "Issue 5 title" })];
      expect(await post(body)).toBe(202);
      await waitFor(() => h.sent.length === 1, "hook delivery after webhook wake");
      expect(h.sent[0]).toMatchObject({
        repo: "o/r",
        kind: "issue",
        number: 5,
        rule: "issue-building-builder",
        agent: "builder",
        label: "building",
      });
      expect(JSON.stringify(h.sent[0])).not.toContain("Issue 5 title");
      expect(wakes).toEqual(["webhook issues", "webhook issues"]);
      expect(h.runnerCalls).toBe(0);
    } finally {
      await close(server);
      await h.engine.stop();
    }
  });

  test("session mode is unchanged and never calls a hook sender", async () => {
    let hookCalls = 0;
    let starts = 0;
    const item = issue(5, ["building"]);
    const sessionConfig = config({ poll: false, existing: "trigger" });
    expect(sessionConfig.jobHook).toBe(false);
    const engine = new Engine({
      config: sessionConfig,
      github: {
        async listOpenItems() {
          return [item];
        },
      },
      store: new MemoryStore(undefined),
      runner: {
        async isRunning() {
          return false;
        },
        async start() {
          starts++;
          return { sessionID: "ses_1", directory: "/repo" };
        },
      },
      hook: {
        async send() {
          hookCalls++;
          return { outcome: "accepted", status: 202 };
        },
      },
      now: () => 1234,
      log: () => {},
    });
    await engine.start();
    await engine.stop();
    expect(starts).toBe(1);
    expect(hookCalls).toBe(0);
    expect(engine.getState().runs[key]).toEqual({
      rule: "issue-building-builder",
      kind: "issue",
      number: 5,
      agent: "builder",
      sha: "",
      status: "started",
      sessionID: "ses_1",
      directory: "/repo",
      at: 1234,
    });
  });
});

describe("Plugin setup job hook wiring", () => {
  test("delivers to the control plane without creating sessions or worktrees", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gh-hook-")));
    const hookRequests: Array<{
      method?: string;
      url?: string;
      headers: IncomingMessage["headers"];
      body: string;
    }> = [];
    const hookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        hookRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(202, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    const githubRequests: string[] = [];
    const githubServer = createServer((req, res) => {
      githubRequests.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/repos/o/r/issues")) {
        res.end(
          JSON.stringify([
            {
              number: 5,
              title: "Secret issue title",
              html_url: "https://github.com/o/r/issues/5",
              state: "open",
              labels: [{ name: "building" }],
              user: { login: "alice" },
            },
          ]),
        );
      } else if (req.url?.startsWith("/repos/o/r/pulls")) {
        res.end(JSON.stringify([]));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    const hookUrl = await listen(hookServer);
    const githubUrl = await listen(githubServer);
    const saved = {
      TEST_HOOK_TOKEN: process.env.TEST_HOOK_TOKEN,
      TEST_GH_TOKEN: process.env.TEST_GH_TOKEN,
    };
    process.env.TEST_HOOK_TOKEN = "hook-secret-123";
    process.env.TEST_GH_TOKEN = "gh-secret-456";
    const prevLog = console.log;
    const prevError = console.error;
    const logs: string[] = [];
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      const { ctx, forbidden } = makeCtx(dir, {
        repo: "o/r",
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: true }],
        worktree: true,
        poll: false,
        existing: "trigger",
        tokenEnv: "TEST_GH_TOKEN",
        apiBase: githubUrl,
        jobHook: { url: `${hookUrl}/jobs`, tokenEnv: "TEST_HOOK_TOKEN", timeoutMs: 1000 },
      });
      const cleanup = await plugin.setup(ctx as never);
      expect(typeof cleanup).toBe("function");
      await waitFor(() => hookRequests.length === 1, "hook request");
      expect(forbidden).toEqual([]);
      expect(hookRequests).toHaveLength(1);
      const req = hookRequests[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("/jobs");
      expect(req.headers["content-type"]).toBe("application/json");
      expect(req.headers.authorization).toBe("Bearer hook-secret-123");
      const body = JSON.parse(req.body) as HookPayload;
      const expected = hookPayload({
        repo: "o/r",
        rule: rule(),
        item: issue(5, ["building"], { title: "Secret issue title" }),
      });
      expect(body).toEqual(expected);
      expect(req.body).not.toContain("Secret issue title");
      expect(req.body).not.toContain("hook-secret-123");
      expect(req.body).not.toContain("gh-secret-456");
      expect(githubRequests.length).toBeGreaterThanOrEqual(2);
      const output = logs.join("\n");
      expect(output).toContain("job hook mode");
      expect(output).not.toContain("hook-secret-123");
      expect(output).not.toContain("gh-secret-456");
      await cleanup?.();
    } finally {
      console.log = prevLog;
      console.error = prevError;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await close(hookServer);
      await close(githubServer);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("logs an error and starts nothing when the hook secret env is missing", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gh-hook-missing-")));
    const githubRequests: string[] = [];
    const githubServer = createServer((req, res) => {
      githubRequests.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      res.end("[]");
    });
    const githubUrl = await listen(githubServer);
    const savedHook = process.env.EMPTY_HOOK_TOKEN;
    const savedGh = process.env.TEST_GH_TOKEN;
    delete process.env.EMPTY_HOOK_TOKEN;
    process.env.TEST_GH_TOKEN = "gh-secret-789";
    const prevLog = console.log;
    const prevError = console.error;
    const logs: string[] = [];
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      const { ctx, forbidden } = makeCtx(dir, {
        repo: "o/r",
        rules: [{ on: "issue", label: "building", agent: "builder" }],
        poll: false,
        existing: "trigger",
        tokenEnv: "TEST_GH_TOKEN",
        apiBase: githubUrl,
        jobHook: { url: `${githubUrl}/hook`, tokenEnv: "EMPTY_HOOK_TOKEN" },
      });
      const cleanup = await plugin.setup(ctx as never);
      expect(cleanup).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(githubRequests).toEqual([]);
      expect(forbidden).toEqual([]);
      const output = logs.join("\n");
      expect(output).toContain("EMPTY_HOOK_TOKEN");
      expect(output).toContain("not starting");
      expect(output).not.toContain("gh-secret-789");
    } finally {
      console.log = prevLog;
      console.error = prevError;
      if (savedHook === undefined) delete process.env.EMPTY_HOOK_TOKEN;
      else process.env.EMPTY_HOOK_TOKEN = savedHook;
      if (savedGh === undefined) delete process.env.TEST_GH_TOKEN;
      else process.env.TEST_GH_TOKEN = savedGh;
      await close(githubServer);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
