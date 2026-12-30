import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import plugin, {
  applyExecutionEvent,
  createStore,
  noteExecutionEvent,
  stateKey,
  worktreeKey,
  type StoreIo,
} from "../src/index.ts";
import type { State } from "../src/types.ts";

const TOKEN_ENV = "GH_TRIGGERS_SETUP_TOKEN";

type SetupCleanup = (options?: { full?: boolean }) => Promise<void> | void;

type RawItem = Record<string, unknown>;

interface SessionInput {
  title: string;
  agent: string;
  location: { directory: string };
  metadata: Record<string, unknown>;
}

interface PromptInput {
  sessionID: string;
  text: string;
}

interface SessionLike {
  id: string;
  projectID: string;
  time?: { created?: number; busy?: unknown; idle?: unknown };
  [key: string]: unknown;
}

interface WorktreeEntry {
  directory: string;
  name?: string;
  [key: string]: unknown;
}

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await flush();
  }
}

function rawIssue(number: number, labels: string[], over: RawItem = {}): RawItem {
  return {
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/Weftsh/mill/issues/${number}`,
    state: "open",
    labels: labels.map((name) => ({ name })),
    user: { login: "octocat" },
    ...over,
  };
}

function rawPull(number: number, labels: string[], sha: string, over: RawItem = {}): RawItem {
  return {
    number,
    title: `PR ${number}`,
    html_url: `https://github.com/Weftsh/mill/pull/${number}`,
    state: "open",
    labels: labels.map((name) => ({ name })),
    draft: false,
    user: { login: "octocat" },
    head: { sha, ref: "feature", repo: { full_name: "Weftsh/mill" } },
    ...over,
  };
}

function captureConsoleError(): { lines: string[]; restore: () => void } {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.error = original;
    },
  };
}

interface EnvOptions {
  plugin: Record<string, unknown>;
  agents?: Array<{ id: string; name: string }>;
}

function createEnv(over: EnvOptions) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gh-triggers-setup-")));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  const projectId = "proj_test";
  const agents = over.agents ?? [{ id: "builder", name: "Builder" }];

  const originalToken = process.env[TOKEN_ENV];
  process.env[TOKEN_ENV] = "setup-test-token";
  const originalFetch = globalThis.fetch;

  const storageMap = new Map<string, unknown>();
  const storage = {
    get: (key: string): Promise<unknown> =>
      Promise.resolve(storageMap.has(key) ? clone(storageMap.get(key)) : undefined),
    set: (key: string, value: unknown): Promise<void> => {
      storageMap.set(key, clone(value));
      return Promise.resolve();
    },
    remove: (key: string): Promise<void> => {
      storageMap.delete(key);
      return Promise.resolve();
    },
  };

  const calls = {
    sessionCreate: [] as SessionInput[],
    sessionPrompt: [] as PromptInput[],
    sessionGet: [] as Array<{ sessionID: string }>,
    sessionRemove: [] as Array<{ sessionID: string }>,
    worktreeCreate: [] as Array<{ projectID: string; name: string }>,
    worktreeList: [] as Array<{ projectID: string }>,
    agentList: 0,
    fetchUrls: [] as string[],
  };

  const sessionIds: string[] = [];
  let autoId = 0;
  function nextSessionId(): string {
    return sessionIds.shift() ?? `ses_auto_${++autoId}`;
  }

  let issuesSource: () => RawItem[] | Promise<RawItem[]> = () => [];
  let pullsSource: () => RawItem[] | Promise<RawItem[]> = () => [];

  let worktreeListImpl = async (_input: { projectID: string }): Promise<WorktreeEntry[]> => [];
  let worktreeCreateImpl = async ({ name }: { projectID: string; name: string }): Promise<WorktreeEntry> => {
    const directory = join(root, "worktrees", name);
    mkdirSync(directory, { recursive: true });
    return { directory };
  };
  let sessionCreateImpl = async (_input: SessionInput, id: string): Promise<SessionLike> => ({
    id,
    projectID: projectId,
    time: { created: 1 },
  });
  let sessionPromptImpl = async (_input: PromptInput): Promise<void> => {};
  let sessionGetImpl = async ({ sessionID }: { sessionID: string }): Promise<SessionLike> => ({
    id: sessionID,
    projectID: projectId,
    time: { created: 1, busy: 2, idle: 1 },
  });
  let sessionRemoveImpl = async (_input: { sessionID: string }): Promise<void> => {};

  globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.fetchUrls.push(url);
    const parsed = new URL(url);
    const isIssues = parsed.pathname.endsWith("/issues");
    const isPulls = parsed.pathname.endsWith("/pulls");
    if (!isIssues && !isPulls) {
      return Response.json({ message: "not found" }, { status: 404 });
    }
    if ((parsed.searchParams.get("page") ?? "1") !== "1") return Response.json([]);
    const items = await (isIssues ? issuesSource : pullsSource)();
    return Response.json(items);
  }) as unknown as typeof fetch;

  const eventQueue: unknown[] = [];
  const eventWaiters = new Set<() => void>();
  const wakeEvents = () => {
    for (const wake of [...eventWaiters]) wake();
    eventWaiters.clear();
  };
  function eventStream(signal?: AbortSignal) {
    const onAbort = () => wakeEvents();
    signal?.addEventListener("abort", onAbort, { once: true });
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            for (;;) {
              if (signal?.aborted) return { done: true as const, value: undefined };
              if (eventQueue.length > 0) return { done: false as const, value: eventQueue.shift() };
              await new Promise<void>((resolve) => eventWaiters.add(resolve));
            }
          },
          async return() {
            return { done: true as const, value: undefined };
          },
        };
      },
    };
  }

  const ctx = {
    location: { directory: repoDir, project: { id: projectId, canonical: repoDir } },
    options: over.plugin,
    event: {
      subscribe: (subscribeOptions?: { signal?: AbortSignal }) => eventStream(subscribeOptions?.signal),
    },
    storage,
    agent: {
      list: async () => {
        calls.agentList++;
        return { location: { directory: repoDir }, data: agents };
      },
    },
    worktree: {
      list: async (input: { projectID: string }): Promise<WorktreeEntry[]> => {
        calls.worktreeList.push(input);
        return worktreeListImpl(input);
      },
      create: async (input: { projectID: string; name: string }): Promise<WorktreeEntry> => {
        calls.worktreeCreate.push(input);
        return worktreeCreateImpl(input);
      },
    },
    session: {
      create: async (input: SessionInput): Promise<SessionLike> => {
        calls.sessionCreate.push(input);
        const id = nextSessionId();
        return sessionCreateImpl(input, id);
      },
      prompt: async (input: PromptInput): Promise<void> => {
        calls.sessionPrompt.push(input);
        await sessionPromptImpl(input);
      },
      get: async (input: { sessionID: string }): Promise<SessionLike> => {
        calls.sessionGet.push(input);
        return sessionGetImpl(input);
      },
      remove: async (input: { sessionID: string }): Promise<void> => {
        calls.sessionRemove.push(input);
        await sessionRemoveImpl(input);
      },
    },
  };

  let restored = false;

  return {
    root,
    repoDir,
    projectId,
    tokenEnv: TOKEN_ENV,
    ctx,
    storage,
    storageMap,
    calls,
    sessionIds,
    key: stateKey(projectId, String(over.plugin.repo)),
    worktreeKey: worktreeKey(projectId, String(over.plugin.repo)),
    setIssues(source: RawItem[] | (() => RawItem[] | Promise<RawItem[]>)) {
      issuesSource = typeof source === "function" ? source : () => source;
    },
    setPulls(source: RawItem[] | (() => RawItem[] | Promise<RawItem[]>)) {
      pullsSource = typeof source === "function" ? source : () => source;
    },
    setWorktreeList(impl: (input: { projectID: string }) => Promise<WorktreeEntry[]> | WorktreeEntry[]) {
      worktreeListImpl = async (input) => impl(input);
    },
    setWorktreeCreate(impl: (input: { projectID: string; name: string }) => Promise<WorktreeEntry> | WorktreeEntry) {
      worktreeCreateImpl = async (input) => impl(input);
    },
    setSessionCreate(impl: (input: SessionInput, id: string) => Promise<SessionLike> | SessionLike) {
      sessionCreateImpl = async (input, id) => impl(input, id);
    },
    setSessionPrompt(impl: (input: PromptInput) => Promise<void> | void) {
      sessionPromptImpl = async (input) => impl(input);
    },
    setSessionGet(impl: (input: { sessionID: string }) => Promise<SessionLike> | SessionLike) {
      sessionGetImpl = async (input) => impl(input);
    },
    setSessionRemove(impl: (input: { sessionID: string }) => Promise<void> | void) {
      sessionRemoveImpl = async (input) => impl(input);
    },
    emit(event: unknown) {
      eventQueue.push(event);
      wakeEvents();
    },
    restore() {
      if (restored) return;
      restored = true;
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env[TOKEN_ENV];
      else process.env[TOKEN_ENV] = originalToken;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function issueOptions(repo = "Weftsh/mill", over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repo,
    poll: false,
    existing: "trigger",
    maxConcurrent: 1,
    tokenEnv: TOKEN_ENV,
    rules: [{ on: "issue", label: "building", agent: "builder", worktree: true }],
    ...over,
  };
}

describe("createStore", () => {
  const scopedState: State = { version: 1, initialized: true, runs: {} };
  const legacyState: State = { version: 1, initialized: true, runs: {} };

  test("returns the scoped key and never reads or removes the legacy key when it is present", async () => {
    const calls: Array<[string, string]> = [];
    const data = new Map<string, unknown>([
      ["scoped", scopedState],
      ["legacy", legacyState],
    ]);
    const storage: StoreIo = {
      async get(key) {
        calls.push(["get", key]);
        return data.has(key) ? clone(data.get(key)) : undefined;
      },
      async set(key, value) {
        calls.push(["set", key]);
        data.set(key, clone(value));
      },
      async remove(key) {
        calls.push(["remove", key]);
        data.delete(key);
      },
    };

    const result = await createStore(storage, "scoped", "legacy").load();
    expect(result).toEqual(scopedState);
    expect(calls).toEqual([["get", "scoped"]]);
    expect(data.get("legacy")).toEqual(legacyState);
  });

  test("migrates a legacy document to the scoped key, setting before removing", async () => {
    const events: string[] = [];
    const data = new Map<string, unknown>([["legacy-state", legacyState]]);
    const storage: StoreIo = {
      async get(key) {
        events.push(`get:${key}`);
        return data.has(key) ? clone(data.get(key)) : undefined;
      },
      async set(key, value) {
        events.push(`set:${key}`);
        data.set(key, clone(value));
      },
      async remove(key) {
        events.push(`remove:${key}`);
        data.delete(key);
      },
    };

    const result = await createStore(storage, "scoped", "legacy-state").load();
    expect(result).toEqual(legacyState);
    expect(data.get("scoped")).toEqual(legacyState);
    expect(data.has("legacy-state")).toBe(false);
    expect(events).toEqual(["get:scoped", "get:legacy-state", "set:scoped", "remove:legacy-state"]);
    expect(events.indexOf("set:scoped")).toBeLessThan(events.indexOf("remove:legacy-state"));
  });

  test("keeps the legacy document untouched and rejects when copying to the scoped key fails", async () => {
    const removes: string[] = [];
    const data = new Map<string, unknown>([["legacy", legacyState]]);
    const storage: StoreIo = {
      async get(key) {
        return data.has(key) ? clone(data.get(key)) : undefined;
      },
      async set() {
        throw new Error("disk full");
      },
      async remove(key) {
        removes.push(key);
        data.delete(key);
      },
    };

    await expect(createStore(storage, "scoped", "legacy").load()).rejects.toThrow("disk full");
    expect(data.get("legacy")).toEqual(legacyState);
    expect(data.has("scoped")).toBe(false);
    expect(removes).toEqual([]);
  });

  test("returns the legacy document but warns when removing the legacy key fails", async () => {
    const data = new Map<string, unknown>([["legacy-state-key", legacyState]]);
    const logged: Array<{ level: string; message: string }> = [];
    const storage: StoreIo = {
      async get(key) {
        return data.has(key) ? clone(data.get(key)) : undefined;
      },
      async set(key, value) {
        data.set(key, clone(value));
      },
      async remove() {
        throw new Error("storage locked");
      },
    };

    const result = await createStore(storage, "scoped", "legacy-state-key", (level, message) => {
      logged.push({ level, message });
    }).load();
    expect(result).toEqual(legacyState);
    expect(data.get("scoped")).toEqual(legacyState);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.level).toBe("warn");
    expect(logged[0]!.message).toContain("legacy-state-key");
    expect(logged[0]!.message).toContain("storage locked");
  });
});

describe("plugin setup integration", () => {
  test("starts a session in a new worktree and saves state plus the worktree map", async () => {
    const env = createEnv({ plugin: issueOptions() });
    const worktreeDir = join(env.root, "gh-issue-7-builder-2");
    env.setIssues([rawIssue(7, ["building"])]);
    env.setWorktreeCreate(({ name }) => {
      mkdirSync(worktreeDir, { recursive: true });
      return { directory: worktreeDir, name };
    });
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        return (
          env.calls.sessionPrompt.length > 0 &&
          state?.runs["issue-building-builder/issue/7"]?.status === "started"
        );
      });

      expect(env.calls.worktreeCreate).toEqual([{ projectID: "proj_test", name: "gh-issue-7-builder" }]);

      expect(env.calls.sessionCreate).toHaveLength(1);
      const created = env.calls.sessionCreate[0]!;
      expect(created.agent).toBe("builder");
      expect(created.title).toBe("[gh issue #7] builder: Issue 7");
      expect(created.location).toEqual({ directory: worktreeDir });
      expect(created.metadata).toEqual({
        source: "opencode-github-triggers",
        repo: "Weftsh/mill",
        rule: "issue-building-builder",
        kind: "issue",
        number: 7,
        sha: "",
      });

      expect(env.calls.sessionPrompt).toHaveLength(1);
      const prompt = env.calls.sessionPrompt[0]!;
      expect(prompt.sessionID).toBe("ses_new");
      expect(prompt.text).toContain("Weftsh/mill issue #7");
      expect(prompt.text).toContain("`building`");
      expect(prompt.text).toContain(worktreeDir);

      const state = env.storageMap.get(env.key) as State;
      expect(state.initialized).toBe(true);
      const record = state.runs["issue-building-builder/issue/7"];
      expect(record).toMatchObject({
        rule: "issue-building-builder",
        kind: "issue",
        number: 7,
        agent: "builder",
        sha: "",
        status: "started",
        sessionID: "ses_new",
        directory: worktreeDir,
      });
      expect(typeof record!.at).toBe("number");

      expect(env.storageMap.get(env.worktreeKey)).toEqual({ "gh-issue-7-builder": worktreeDir });
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("reuses a saved worktree directory without listing or creating worktrees", async () => {
    const env = createEnv({ plugin: issueOptions() });
    const customDir = join(env.root, "custom-existing");
    mkdirSync(customDir, { recursive: true });
    env.storageMap.set(env.worktreeKey, { "gh-issue-7-builder": customDir });
    env.setIssues([rawIssue(7, ["building"])]);
    env.setWorktreeList(() => {
      throw new Error("worktree.list should not be called");
    });
    env.setWorktreeCreate(() => {
      throw new Error("worktree.create should not be called");
    });
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        return state?.runs["issue-building-builder/issue/7"]?.status === "started";
      });

      expect(env.calls.worktreeCreate).toEqual([]);
      expect(env.calls.worktreeList).toEqual([]);
      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(env.calls.sessionCreate[0]!.location).toEqual({ directory: customDir });

      const state = env.storageMap.get(env.key) as State;
      expect(state.runs["issue-building-builder/issue/7"]).toMatchObject({
        status: "started",
        sessionID: "ses_new",
        directory: customDir,
      });
      expect(env.storageMap.get(env.worktreeKey)).toEqual({ "gh-issue-7-builder": customDir });
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("a failed prompt removes the empty session and records a failed start", async () => {
    const env = createEnv({ plugin: issueOptions() });
    env.setIssues([rawIssue(7, ["building"])]);
    env.sessionIds.push("ses_fail");
    env.setSessionPrompt(() => {
      throw new Error("boom");
    });
    const captured = captureConsoleError();
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        return state?.runs["issue-building-builder/issue/7"]?.status === "failed";
      });

      expect(env.calls.sessionRemove).toEqual([{ sessionID: "ses_fail" }]);

      const state = env.storageMap.get(env.key) as State;
      const record = state.runs["issue-building-builder/issue/7"]!;
      expect(record.status).toBe("failed");
      expect(record.sessionID).toBeUndefined();
      expect(Object.values(state.runs).some((run) => run.status === "started")).toBe(false);

      const errors = captured.lines.join("\n");
      expect(errors).toContain("could not start builder for issue #7");
      expect(errors).toContain("sending the prompt failed: boom");
    } finally {
      captured.restore();
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("isRunning fails closed on a read error and does not start a duplicate session", async () => {
    const env = createEnv({
      plugin: {
        repo: "Weftsh/mill",
        poll: false,
        existing: "trigger",
        maxConcurrent: 2,
        tokenEnv: TOKEN_ENV,
        rules: [{ on: "pull_request", label: "needs-qa", agent: "builder" }],
      },
    });
    const oldSha = "a".repeat(40);
    const newSha = "b".repeat(40);
    env.storageMap.set(env.key, {
      version: 1,
      initialized: true,
      runs: {
        "pr-needs-qa-builder/pull_request/3": {
          rule: "pr-needs-qa-builder",
          kind: "pull_request",
          number: 3,
          agent: "builder",
          sha: oldSha,
          status: "started",
          sessionID: "ses_old",
          directory: env.repoDir,
          at: 1,
        },
      },
    } satisfies State);
    env.setIssues([]);
    env.setPulls([rawPull(3, ["needs-qa"], newSha)]);
    env.setSessionGet(({ sessionID }) => {
      if (sessionID === "ses_old") throw new Error("session store unavailable");
      return { id: sessionID, projectID: env.projectId, time: { created: 1, busy: 2, idle: 1 } };
    });
    env.sessionIds.push("ses_new");
    const captured = captureConsoleError();
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(
        () =>
          env.calls.fetchUrls.length >= 2 &&
          env.calls.sessionGet.some((call) => call.sessionID === "ses_old") &&
          captured.lines.some((line) => line.includes("treating it as running")),
      );
      await flush();
      await flush();

      expect(env.calls.sessionCreate).toEqual([]);
      expect(captured.lines.join("\n")).toContain("treating it as running");
    } finally {
      captured.restore();
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("isRunning treats a missing session as idle and starts the new head commit", async () => {
    const env = createEnv({
      plugin: {
        repo: "Weftsh/mill",
        poll: false,
        existing: "trigger",
        maxConcurrent: 2,
        tokenEnv: TOKEN_ENV,
        rules: [{ on: "pull_request", label: "needs-qa", agent: "builder" }],
      },
    });
    const oldSha = "a".repeat(40);
    const newSha = "b".repeat(40);
    env.storageMap.set(env.key, {
      version: 1,
      initialized: true,
      runs: {
        "pr-needs-qa-builder/pull_request/3": {
          rule: "pr-needs-qa-builder",
          kind: "pull_request",
          number: 3,
          agent: "builder",
          sha: oldSha,
          status: "started",
          sessionID: "ses_old",
          directory: env.repoDir,
          at: 1,
        },
      },
    } satisfies State);
    env.setIssues([]);
    env.setPulls([rawPull(3, ["needs-qa"], newSha)]);
    env.setSessionGet(({ sessionID }) => {
      if (sessionID === "ses_old") throw new Error("Session not found");
      return { id: sessionID, projectID: env.projectId, time: { created: 1, busy: 2, idle: 1 } };
    });
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        const record = state?.runs["pr-needs-qa-builder/pull_request/3"];
        return record?.status === "started" && record.sessionID === "ses_new" && record.sha === newSha;
      });

      expect(env.calls.sessionCreate).toHaveLength(1);
      const created = env.calls.sessionCreate[0]!;
      expect(created.agent).toBe("builder");
      expect(created.title).toBe("[gh PR #3] builder: PR 3");
      expect(created.location).toEqual({ directory: env.repoDir });
      expect(created.metadata).toEqual({
        source: "opencode-github-triggers",
        repo: "Weftsh/mill",
        rule: "pr-needs-qa-builder",
        kind: "pull_request",
        number: 3,
        sha: newSha,
      });

      const state = env.storageMap.get(env.key) as State;
      expect(state.runs["pr-needs-qa-builder/pull_request/3"]).toMatchObject({
        status: "started",
        sessionID: "ses_new",
        sha: newSha,
        directory: env.repoDir,
      });
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("existing trigger migrates the legacy state key and starts only the new issue", async () => {
    const env = createEnv({
      plugin: {
        repo: "Weftsh/mill",
        poll: false,
        existing: "trigger",
        maxConcurrent: 2,
        tokenEnv: TOKEN_ENV,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      },
    });
    const legacyState: State = {
      version: 1,
      initialized: true,
      runs: {
        "issue-building-builder/issue/1": {
          rule: "issue-building-builder",
          kind: "issue",
          number: 1,
          agent: "builder",
          sha: "",
          status: "started",
          sessionID: "ses_old",
          directory: env.repoDir,
          at: 1,
        },
      },
    };
    env.storageMap.set("state", clone(legacyState));
    env.setIssues([rawIssue(1, ["building"]), rawIssue(2, ["building"])]);
    env.setSessionGet(({ sessionID }) => {
      if (sessionID === "ses_old") {
        return { id: "ses_old", projectID: env.projectId, time: { created: 1, busy: 5, idle: 2 } };
      }
      return { id: sessionID, projectID: env.projectId, time: { created: 1, busy: 2, idle: 1 } };
    });
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        return (
          !env.storageMap.has("state") &&
          state?.runs["issue-building-builder/issue/1"]?.sessionID === "ses_old" &&
          state?.runs["issue-building-builder/issue/2"]?.status === "started"
        );
      });

      expect(env.storageMap.has("state")).toBe(false);
      const state = env.storageMap.get(env.key) as State;
      expect(state.initialized).toBe(true);
      expect(state.runs["issue-building-builder/issue/1"]).toMatchObject({
        status: "started",
        sessionID: "ses_old",
      });
      expect(state.runs["issue-building-builder/issue/2"]).toMatchObject({
        status: "started",
        sessionID: "ses_new",
        directory: env.repoDir,
      });

      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(env.calls.sessionCreate[0]!.metadata).toMatchObject({ kind: "issue", number: 2 });
      expect(env.calls.sessionPrompt).toHaveLength(1);
      expect(env.calls.sessionPrompt[0]!.sessionID).toBe("ses_new");
      expect(env.calls.worktreeCreate).toEqual([]);
      expect(env.calls.worktreeList).toEqual([]);
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("existing ignore migrates legacy state and treats a running session as using the only slot", async () => {
    const env = createEnv({
      plugin: {
        repo: "Weftsh/mill",
        poll: false,
        existing: "ignore",
        maxConcurrent: 1,
        tokenEnv: TOKEN_ENV,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      },
    });
    const legacyState: State = {
      version: 1,
      initialized: true,
      runs: {
        "issue-building-builder/issue/1": {
          rule: "issue-building-builder",
          kind: "issue",
          number: 1,
          agent: "builder",
          sha: "",
          status: "started",
          sessionID: "ses_old",
          directory: env.repoDir,
          at: 1,
        },
      },
    };
    env.storageMap.set("state", clone(legacyState));
    noteExecutionEvent(env.repoDir, { type: "session.execution.started", data: { sessionID: "ses_old" } });
    env.setIssues([rawIssue(1, ["building"]), rawIssue(2, ["building"])]);
    env.setSessionGet(({ sessionID }) => {
      if (sessionID === "ses_old") {
        return { id: "ses_old", projectID: env.projectId, time: { created: 1, busy: 5, idle: 2 } };
      }
      return { id: sessionID, projectID: env.projectId, time: { created: 1, busy: 2, idle: 1 } };
    });
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(
        () =>
          !env.storageMap.has("state") &&
          env.storageMap.has(env.key) &&
          env.calls.fetchUrls.length >= 2 &&
          env.calls.sessionGet.some((call) => call.sessionID === "ses_old"),
      );
      await flush();
      await flush();
      await flush();

      expect(env.calls.sessionCreate).toEqual([]);
      expect(env.storageMap.has("state")).toBe(false);
      const state = env.storageMap.get(env.key) as State;
      expect(state.runs["issue-building-builder/issue/1"]).toMatchObject({
        status: "started",
        sessionID: "ses_old",
      });
      expect(state.runs["issue-building-builder/issue/2"]).toBeUndefined();
      expect(Object.keys(state.runs)).toEqual(["issue-building-builder/issue/1"]);
      expect(env.calls.worktreeCreate).toEqual([]);
      expect(env.calls.worktreeList).toEqual([]);
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("replacement waits for the old instance's in-flight poll and never duplicates the session", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        maxConcurrent: 1,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    const gate = deferred<void>();
    let firstIssuesCall = true;
    env.setIssues(() => {
      if (firstIssuesCall) {
        firstIssuesCall = false;
        return gate.promise.then(() => [rawIssue(9, ["building"])]);
      }
      return [rawIssue(9, ["building"])];
    });
    env.setPulls([]);
    env.sessionIds.push("ses_new");
    let cleanup1: SetupCleanup | undefined;
    let cleanup2: SetupCleanup | undefined;
    let setup2Promise: Promise<SetupCleanup | undefined> | undefined;
    let setup2Settled = false;

    try {
      cleanup1 = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup1).toBeDefined();

      await waitFor(() => env.calls.fetchUrls.length >= 1);
      expect(env.calls.fetchUrls).toHaveLength(1);

      setup2Promise = Promise.resolve(plugin.setup(env.ctx as never)).then((cleanup) => {
        setup2Settled = true;
        return cleanup ?? undefined;
      });
      for (let i = 0; i < 10; i++) await flush();

      // Setup returns without waiting for the old poll (waiting there could deadlock a prompt);
      // the new engine's state load waits for it instead, so nothing new has started or fetched.
      expect(setup2Settled).toBe(true);
      expect(env.calls.sessionCreate).toEqual([]);
      expect(env.calls.fetchUrls).toHaveLength(1);

      gate.resolve();
      cleanup2 = await setup2Promise;
      expect(cleanup2).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        return state?.runs["issue-building-builder/issue/9"]?.status === "started";
      });

      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(env.calls.sessionPrompt).toHaveLength(1);
      expect(env.calls.sessionPrompt[0]!.sessionID).toBe("ses_new");
      const state = env.storageMap.get(env.key) as State;
      expect(state.initialized).toBe(true);
      expect(state.runs["issue-building-builder/issue/9"]).toMatchObject({
        status: "started",
        sessionID: "ses_new",
        directory: env.repoDir,
      });
      expect(env.calls.fetchUrls).toHaveLength(4);
    } finally {
      gate.resolve();
      if (setup2Promise) {
        try {
          cleanup2 ??= await setup2Promise;
        } catch {
          // Preserve the original failure.
        }
      }
      await cleanup2?.({ full: true });
      await cleanup1?.({ full: true });
      env.restore();
    }
  });

  test("waits for the new execution's busy mark to appear after prompting", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    env.setIssues([rawIssue(7, ["building"])]);
    env.sessionIds.push("ses_new");
    let busyChecks = 0;
    env.setSessionGet(({ sessionID }) => {
      if (sessionID !== "ses_new") {
        return { id: sessionID, projectID: env.projectId, time: { created: 1 } };
      }
      busyChecks++;
      if (busyChecks <= 2) return { id: sessionID, projectID: env.projectId };
      return { id: sessionID, projectID: env.projectId, time: { created: 1, busy: 2, idle: 1 } };
    });
    let cleanup: SetupCleanup | undefined;

    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();

      await waitFor(() => {
        const state = env.storageMap.get(env.key) as State | undefined;
        return state?.runs["issue-building-builder/issue/7"]?.status === "started";
      });

      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(busyChecks).toBeGreaterThanOrEqual(3);
      expect(env.calls.sessionGet.filter((call) => call.sessionID === "ses_new").length).toBeGreaterThanOrEqual(3);

      const state = env.storageMap.get(env.key) as State;
      expect(state.runs["issue-building-builder/issue/7"]).toMatchObject({
        status: "started",
        sessionID: "ses_new",
      });
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("a session left busy by a server restart no longer counts as running", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    const state: State = {
      version: 1,
      initialized: true,
      runs: {
        "issue-building-builder/issue/1": {
          rule: "issue-building-builder",
          kind: "issue",
          number: 1,
          agent: "builder",
          sha: "",
          status: "started",
          sessionID: "ses_stale",
          directory: env.repoDir,
          at: 1,
        },
      },
    };
    env.storageMap.set(env.key, clone(state));
    env.setIssues([rawIssue(2, ["building"])]);
    env.setSessionGet(({ sessionID }) => ({
      id: sessionID,
      projectID: env.projectId,
      time: { created: 1, updated: 2, busy: 2 },
    }));
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;
    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();
      await waitFor(() => {
        const saved = env.storageMap.get(env.key) as State | undefined;
        return saved?.runs["issue-building-builder/issue/2"]?.status === "started";
      });
      await flush();
      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(env.calls.sessionCreate[0]!.metadata.number).toBe(2);
      const saved = env.storageMap.get(env.key) as State;
      expect(saved.orphans).toBeUndefined();
    } finally {
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("a terminal execution event clears an inherited live session so the slot frees", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        maxConcurrent: 1,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    const state: State = {
      version: 1,
      initialized: true,
      runs: {
        "issue-building-builder/issue/1": {
          rule: "issue-building-builder",
          kind: "issue",
          number: 1,
          agent: "builder",
          sha: "",
          status: "started",
          sessionID: "ses_live",
          directory: env.repoDir,
          at: 1,
        },
      },
    };
    env.storageMap.set(env.key, clone(state));
    noteExecutionEvent(env.repoDir, { type: "session.execution.started", data: { sessionID: "ses_live" } });
    const gate = deferred<RawItem[]>();
    let firstIssues = true;
    env.setIssues(() => {
      if (firstIssues) {
        firstIssues = false;
        return gate.promise;
      }
      return [rawIssue(2, ["building"])];
    });
    env.setSessionGet(({ sessionID }) => ({
      id: sessionID,
      projectID: env.projectId,
      time: { created: 1, busy: 2, idle: 1 },
    }));
    env.sessionIds.push("ses_new");
    let cleanup: SetupCleanup | undefined;
    try {
      cleanup = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup).toBeDefined();
      await waitFor(() => env.calls.fetchUrls.length >= 1);
      env.emit({ type: "session.execution.failed", data: { sessionID: "ses_live" } });
      for (let i = 0; i < 5; i++) await flush();
      gate.resolve([rawIssue(2, ["building"])]);
      await waitFor(() => {
        const saved = env.storageMap.get(env.key) as State | undefined;
        return saved?.runs["issue-building-builder/issue/2"]?.status === "started";
      });
      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(env.calls.sessionCreate[0]!.metadata.number).toBe(2);
      const saved = env.storageMap.get(env.key) as State;
      expect(saved.orphans).toBeUndefined();
      expect(saved.runs["issue-building-builder/issue/1"]).toBeUndefined();
    } finally {
      gate.resolve([]);
      await cleanup?.({ full: true });
      env.restore();
    }
  });

  test("a new setup waits for a poll that outlived the old instance's no-arg cleanup", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        maxConcurrent: 1,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    const gate = deferred<RawItem[]>();
    let firstIssues = true;
    env.setIssues(() => {
      if (firstIssues) {
        firstIssues = false;
        return gate.promise;
      }
      return [rawIssue(9, ["building"])];
    });
    env.setPulls([]);
    env.sessionIds.push("ses_new");
    let cleanup1: SetupCleanup | undefined;
    let cleanup2: SetupCleanup | undefined;
    let setup2Promise: Promise<SetupCleanup | undefined> | undefined;
    let setup2Settled = false;
    try {
      cleanup1 = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup1).toBeDefined();
      await waitFor(() => env.calls.fetchUrls.length >= 1);

      // OpenCode calls the old cleanup with no arguments (bounded wait), then setup again.
      await cleanup1!();
      expect(env.calls.sessionCreate).toEqual([]);

      setup2Promise = Promise.resolve(plugin.setup(env.ctx as never)).then((cleanup) => {
        setup2Settled = true;
        return cleanup ?? undefined;
      });
      cleanup2 = await setup2Promise;
      expect(setup2Settled).toBe(true);
      expect(env.calls.sessionCreate).toEqual([]);
      for (let i = 0; i < 5; i++) await flush();
      // The new engine is still waiting for the old poll before reading state, so no new fetch.
      expect(env.calls.fetchUrls).toHaveLength(1);

      gate.resolve([rawIssue(9, ["building"])]);
      await waitFor(() => {
        const saved = env.storageMap.get(env.key) as State | undefined;
        return saved?.runs["issue-building-builder/issue/9"]?.status === "started";
      });

      expect(env.calls.sessionCreate).toHaveLength(1);
      const saved = env.storageMap.get(env.key) as State;
      expect(saved.runs["issue-building-builder/issue/9"]).toMatchObject({
        status: "started",
        sessionID: "ses_new",
      });
    } finally {
      gate.resolve([]);
      if (setup2Promise) {
        try {
          cleanup2 ??= await setup2Promise;
        } catch {
          // Preserve the original failure.
        }
      }
      await cleanup2?.({ full: true });
      await cleanup1?.({ full: true });
      env.restore();
    }
  });

  test("reload while a prompt waits for the new setup does not deadlock", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        maxConcurrent: 1,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    env.setIssues([rawIssue(9, ["building"])]);
    env.setPulls([]);
    env.sessionIds.push("ses_one");
    const setup2Done = deferred<void>();
    let promptCalls = 0;
    env.setSessionPrompt(async () => {
      promptCalls++;
      if (promptCalls === 1) {
        // The real server's prompt handler waits for the plugin setup to resolve.
        await setup2Done.promise;
      }
    });
    let cleanup1: SetupCleanup | undefined;
    let cleanup2: SetupCleanup | undefined;
    let oldCleanup: Promise<void> | undefined;
    try {
      cleanup1 = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup1).toBeDefined();
      await waitFor(() => promptCalls === 1);

      oldCleanup = Promise.resolve(cleanup1!());
      // The new setup must resolve while the old prompt is still blocked on it.
      cleanup2 = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup2).toBeDefined();

      setup2Done.resolve();
      await oldCleanup;
      await waitFor(() => {
        const saved = env.storageMap.get(env.key) as State | undefined;
        return saved?.runs["issue-building-builder/issue/9"]?.status === "started";
      });
      for (let i = 0; i < 5; i++) await flush();
      expect(env.calls.sessionCreate).toHaveLength(1);
    } finally {
      setup2Done.resolve();
      await oldCleanup;
      await cleanup2?.({ full: true });
      await cleanup1?.({ full: true });
      env.restore();
    }
  });
  test("two reloads during one slow start still produce one session", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        maxConcurrent: 1,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    env.setIssues([rawIssue(9, ["building"])]);
    env.setPulls([]);
    env.sessionIds.push("ses_A");
    const promptGate = deferred<void>();
    let promptCalls = 0;
    env.setSessionPrompt(async () => {
      promptCalls++;
      if (promptCalls === 1) await promptGate.promise;
    });
    let cleanupA: SetupCleanup | undefined;
    let cleanupB: SetupCleanup | undefined;
    let cleanupC: SetupCleanup | undefined;
    try {
      cleanupA = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanupA).toBeDefined();
      await waitFor(() => promptCalls === 1);

      // Reload 1 while A's prompt is still in flight; its cleanup uses the bounded wait.
      const cleanupAFirst = Promise.resolve(cleanupA!());
      cleanupB = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanupB).toBeDefined();
      for (let i = 0; i < 5; i++) await flush();

      // Reload 2 before A's poll has finished: B's engine never polled, so its settling
      // promise must still chain onto A's pending one.
      await cleanupB!();
      cleanupC = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanupC).toBeDefined();
      for (let i = 0; i < 5; i++) await flush();
      expect(env.calls.sessionCreate).toHaveLength(1);

      promptGate.resolve();
      await cleanupAFirst;
      await waitFor(() => {
        const saved = env.storageMap.get(env.key) as State | undefined;
        return saved?.runs["issue-building-builder/issue/9"]?.status === "started";
      });
      for (let i = 0; i < 10; i++) await flush();

      expect(env.calls.sessionCreate).toHaveLength(1);
      expect(env.calls.sessionPrompt).toHaveLength(1);
      const saved = env.storageMap.get(env.key) as State;
      expect(saved.runs["issue-building-builder/issue/9"]?.sessionID).toBe("ses_A");
    } finally {
      promptGate.resolve();
      await cleanupC?.({ full: true });
      await cleanupB?.({ full: true });
      await cleanupA?.({ full: true });
      env.restore();
    }
  });

  test("a second copy of the plugin module shares running sessions (upgrade)", async () => {
    const env = createEnv({
      plugin: issueOptions("Weftsh/mill", {
        maxConcurrent: 1,
        rules: [{ on: "issue", label: "building", agent: "builder", worktree: false }],
      }),
    });
    env.setIssues([rawIssue(9, ["building"])]);
    env.setPulls([]);
    env.sessionIds.push("ses_A");
    env.setSessionGet(({ sessionID }) => ({
      id: sessionID,
      projectID: env.projectId,
      time: { created: 1, busy: 2, idle: 1 },
    }));
    const repoRoot = resolve(import.meta.dir, "..");
    const copyRoot = mkdtempSync(join(repoRoot, ".upgrade-test-"));
    let cleanup1: SetupCleanup | undefined;
    let cleanup2: SetupCleanup | undefined;
    try {
      cleanup1 = (await plugin.setup(env.ctx as never)) ?? undefined;
      expect(cleanup1).toBeDefined();
      await waitFor(() => {
        const saved = env.storageMap.get(env.key) as State | undefined;
        return saved?.runs["issue-building-builder/issue/9"]?.status === "started";
      });
      expect(env.calls.sessionCreate).toHaveLength(1);

      cpSync(join(repoRoot, "src"), join(copyRoot, "src"), { recursive: true });
      const copied = (await import(pathToFileURL(join(copyRoot, "src", "index.ts")).href)) as {
        default: typeof plugin;
      };
      env.setIssues([rawIssue(9, ["building"]), rawIssue(10, ["building"])]);
      cleanup2 = (await copied.default.setup(env.ctx as never)) ?? undefined;
      expect(cleanup2).toBeDefined();
      await waitFor(() => env.calls.fetchUrls.length >= 4);
      for (let i = 0; i < 10; i++) await flush();

      expect(env.calls.sessionCreate).toHaveLength(1);
      const saved = env.storageMap.get(env.key) as State;
      expect(saved.runs["issue-building-builder/issue/9"]?.sessionID).toBe("ses_A");
      expect(saved.runs["issue-building-builder/issue/10"]).toBeUndefined();
    } finally {
      await cleanup2?.({ full: true });
      await cleanup1?.({ full: true });
      rmSync(copyRoot, { recursive: true, force: true });
      env.restore();
    }
  });});

describe("execution liveness tracking", () => {
  test("applyExecutionEvent tracks started sessions and clears them on every terminal event", () => {
    const live = new Set<string>();
    applyExecutionEvent(live, { type: "session.execution.started", data: { sessionID: "ses_1" } });
    expect([...live]).toEqual(["ses_1"]);
    applyExecutionEvent(live, { type: "session.execution.started", data: { sessionID: "ses_2" } });
    applyExecutionEvent(live, { type: "session.execution.failed", data: { sessionID: "ses_1" } });
    expect([...live]).toEqual(["ses_2"]);
    applyExecutionEvent(live, { type: "session.execution.succeeded", data: { sessionID: "ses_2" } });
    expect([...live]).toEqual([]);
    applyExecutionEvent(live, { type: "session.execution.interrupted", data: { sessionID: "ses_3" } });
    applyExecutionEvent(live, { type: "session.created", data: { sessionID: "ses_4" } });
    applyExecutionEvent(live, { type: "session.execution.started", data: {} });
    applyExecutionEvent(live, { type: "session.execution.started", data: { sessionID: 5 } });
    applyExecutionEvent(live, null);
    expect([...live]).toEqual([]);
  });
});
