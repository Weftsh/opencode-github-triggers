import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, {
  applyExecutionEvent,
  isCanonicalLocation,
  isMissingSessionError,
  isSessionRunning,
  resolveToken,
  stateKey,
  toMillis,
  waitForExecutionStart,
  worktreeKey,
  worktreeName,
} from "../src/index.ts";
import { config, issue, pr, rule } from "./helpers.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "github-triggers-")));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function fakeGh(script: string): string {
  const dir = tempDir();
  const path = join(dir, "gh");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return dir;
}

describe("isCanonicalLocation", () => {
  test("true for the canonical checkout and false for a worktree", () => {
    const repo = tempDir();
    const worktree = join(repo, ".worktrees", "task1");
    mkdirSync(worktree, { recursive: true });
    const make = (directory: string) => ({
      location: { directory, project: { id: "p", canonical: repo } },
    });
    expect(isCanonicalLocation(make(repo) as never)).toBe(true);
    expect(isCanonicalLocation(make(worktree) as never)).toBe(false);
  });

  test("compares resolved paths so symlinks and trailing slashes do not matter", () => {
    const repo = tempDir();
    const link = join(tempDir(), "link");
    symlinkSync(repo, link);
    const make = (directory: string) => ({
      location: { directory, project: { id: "p", canonical: repo } },
    });
    expect(isCanonicalLocation(make(link) as never)).toBe(true);
    expect(isCanonicalLocation(make(`${repo}/`) as never)).toBe(true);
    expect(isCanonicalLocation(make(`${repo}/.`) as never)).toBe(true);
  });
});

describe("session running state", () => {
  test("toMillis accepts epoch numbers, ISO strings, Dates and DateTime-like objects", () => {
    expect(toMillis(1700000000123)).toBe(1700000000123);
    expect(toMillis("2023-11-14T22:13:20.123Z")).toBe(1700000000123);
    expect(toMillis(new Date(1700000000123))).toBe(1700000000123);
    expect(toMillis({ epochMillis: 1700000000123 })).toBe(1700000000123);
    expect(toMillis({ epochMilliseconds: 1700000000123 })).toBe(1700000000123);
    // Effect's DateTime shape: a tagged value with epochMilliseconds.
    expect(toMillis({ _tag: "DateTime", epochMillis: undefined, epochMilliseconds: 1700000000123 })).toBe(1700000000123);
    expect(toMillis(undefined)).toBeUndefined();
    expect(toMillis(null)).toBeUndefined();
    expect(toMillis("not a date")).toBeUndefined();
    expect(toMillis({})).toBeUndefined();
    expect(toMillis({ epochMillis: "1700000000123" })).toBeUndefined();
    expect(toMillis({ epochMilliseconds: "1700000000123" })).toBeUndefined();
    expect(toMillis(Number.NaN)).toBeUndefined();
    expect(toMillis(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  test("never ran or finished sessions are idle; a busy start newer than the last idle is running", () => {
    expect(isSessionRunning(undefined)).toBe(false);
    expect(isSessionRunning({})).toBe(false);
    expect(isSessionRunning({ time: {} })).toBe(false);
    expect(isSessionRunning({ time: { busy: 100, idle: 200 } })).toBe(false);
    expect(isSessionRunning({ time: { busy: 200, idle: 200 } })).toBe(false);
    expect(isSessionRunning({ time: { busy: 300, idle: 200 } })).toBe(true);
    // An execution that is still in flight has no completed end yet.
    expect(isSessionRunning({ time: { busy: 100 } })).toBe(true);
    // Same values in the shape the API sends them.
    expect(isSessionRunning({ time: { busy: "2026-01-01T00:00:01.000Z", idle: "2026-01-01T00:00:00.000Z" } })).toBe(true);
    expect(isSessionRunning({ time: { busy: 1700000000000, idle: 1700000001000 } })).toBe(false);
  });
});

describe("isMissingSessionError", () => {
  test("recognises 404s, not-found error names and not-found messages", () => {
    expect(isMissingSessionError({ status: 404 })).toBe(true);
    expect(isMissingSessionError({ name: "SessionNotFoundError" })).toBe(true);
    expect(isMissingSessionError({ _tag: "SessionNotFoundError" })).toBe(true);
    expect(isMissingSessionError(new Error("Session not found"))).toBe(true);
    expect(isMissingSessionError(new Error("SessionNotFound"))).toBe(true);
    expect(isMissingSessionError(new Error("404 Not Found"))).toBe(true);
  });

  test("does not classify network, server or type errors as a missing session", () => {
    expect(isMissingSessionError(new Error("fetch failed: ECONNRESET"))).toBe(false);
    expect(isMissingSessionError(new Error("500 Internal Server Error"))).toBe(false);
    expect(isMissingSessionError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isMissingSessionError({ status: 500, name: "ServerError" })).toBe(false);
  });

  test("non-objects are not missing-session errors", () => {
    expect(isMissingSessionError(undefined)).toBe(false);
    expect(isMissingSessionError(null)).toBe(false);
    expect(isMissingSessionError("oops")).toBe(false);
    expect(isMissingSessionError(404)).toBe(false);
  });
});

describe("waitForExecutionStart", () => {
  test("resolves immediately without sleeping when busy is already present", async () => {
    let gets = 0;
    let sleeps = 0;
    await waitForExecutionStart(
      async () => {
        gets++;
        return { time: { busy: 123 } };
      },
      1000,
      async () => {
        sleeps++;
      },
      25,
    );
    expect(gets).toBe(1);
    expect(sleeps).toBe(0);
  });

  test("polls until busy appears", async () => {
    const responses = [{}, {}, { time: { busy: 123 } }];
    let gets = 0;
    let sleeps = 0;
    await waitForExecutionStart(
      async () => {
        const next = responses[gets++];
        return next;
      },
      1000,
      async () => {
        sleeps++;
      },
      25,
    );
    expect(gets).toBe(3);
    expect(sleeps).toBe(2);
  });

  test("gives up after the configured attempts when busy never appears", async () => {
    let gets = 0;
    let sleeps = 0;
    await waitForExecutionStart(
      async () => {
        gets++;
        return {};
      },
      50,
      async () => {
        sleeps++;
      },
      25,
    );
    expect(gets).toBe(2);
    expect(sleeps).toBe(1);
  });

  test("returns immediately when the getter throws", async () => {
    let gets = 0;
    let sleeps = 0;
    await waitForExecutionStart(
      async () => {
        gets++;
        throw new Error("boom");
      },
      1000,
      async () => {
        sleeps++;
      },
      25,
    );
    expect(gets).toBe(1);
    expect(sleeps).toBe(0);
  });
});

describe("state keys", () => {
  test("include the project id, lowercase the repo and use distinct prefixes", () => {
    expect(stateKey("proj-1", "Owner/Repo")).toBe("state:proj-1:owner/repo");
    expect(worktreeKey("proj-1", "Owner/Repo")).toBe("worktrees:proj-1:owner/repo");
    expect(stateKey("proj-1", "Owner/Repo")).toBe(stateKey("proj-1", "owner/repo"));
    expect(stateKey("proj-1", "o/r")).toBe(stateKey("proj-1", "o/r"));
    expect(worktreeKey("proj-1", "o/r")).toBe(worktreeKey("proj-1", "o/r"));
    expect(stateKey("proj-1", "o/r")).not.toBe(worktreeKey("proj-1", "o/r"));
    expect(stateKey("proj-1", "o/r")).not.toBe(stateKey("proj-2", "o/r"));
  });
});

describe("resolveToken", () => {
  const tokenEnv = "TEST_GH_TOKEN_INDEX_TEST";
  const originalToken = process.env[tokenEnv];
  const originalPath = process.env.PATH;

  function restoreEnv(): void {
    if (originalToken === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = originalToken;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }

  test("returns the trimmed token from the configured env var", async () => {
    try {
      process.env[tokenEnv] = "  env-token \n";
      expect(await resolveToken(config({ tokenEnv }))).toBe("env-token");
    } finally {
      restoreEnv();
    }
  });

  test("falls back to `gh auth token` when the env var is unset", async () => {
    try {
      delete process.env[tokenEnv];
      const dir = fakeGh("#!/bin/sh\necho tok-from-gh\n");
      process.env.PATH = dir;
      expect(await resolveToken(config({ tokenEnv }))).toBe("tok-from-gh");
    } finally {
      restoreEnv();
    }
  });

  test("falls back to `gh auth token` when the env var is whitespace only", async () => {
    try {
      process.env[tokenEnv] = "   \n";
      const dir = fakeGh("#!/bin/sh\necho tok-from-gh\n");
      process.env.PATH = dir;
      expect(await resolveToken(config({ tokenEnv }))).toBe("tok-from-gh");
    } finally {
      restoreEnv();
    }
  });

  test("returns undefined when `gh auth token` fails", async () => {
    try {
      delete process.env[tokenEnv];
      const dir = fakeGh("#!/bin/sh\nexit 1\n");
      process.env.PATH = dir;
      expect(await resolveToken(config({ tokenEnv }))).toBeUndefined();
    } finally {
      restoreEnv();
    }
  });
});

describe("plugin setup smoke tests", () => {
  function captureConsoleError(): { lines: string[]; restore: () => void } {
    const original = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    return {
      lines,
      restore: () => {
        console.error = original;
      },
    };
  }

  test("returns undefined for a non-canonical directory without touching APIs", async () => {
    const repo = tempDir();
    const worktree = join(repo, ".worktrees", "task1");
    mkdirSync(worktree, { recursive: true });
    const accessed: string[] = [];
    const ctx = new Proxy(
      { location: { directory: worktree, project: { id: "p", canonical: repo } } },
      {
        get(target, prop, receiver) {
          if (prop === "location") return Reflect.get(target, prop, receiver);
          accessed.push(String(prop));
          throw new Error(`unexpected access to ctx.${String(prop)}`);
        },
      },
    );
    const cleanup = await plugin.setup(ctx as never);
    expect(cleanup).toBeUndefined();
    expect(accessed).toEqual([]);
  });

  test("returns undefined and logs invalid configuration before needing a token", async () => {
    const dir = tempDir();
    const ctx = {
      location: { directory: dir, project: { id: "p", canonical: dir } },
      options: {},
      storage: {
        get() {
          throw new Error("storage should not be touched");
        },
        set() {
          throw new Error("storage should not be touched");
        },
      },
      agent: {
        list() {
          throw new Error("agent should not be touched");
        },
      },
      session: {
        get() {
          throw new Error("session should not be touched");
        },
      },
    };
    const captured = captureConsoleError();
    try {
      const cleanup = await plugin.setup(ctx as never);
      expect(cleanup).toBeUndefined();
    } finally {
      captured.restore();
    }
    expect(captured.lines).toHaveLength(1);
    expect(captured.lines[0]).toContain("[github-triggers] invalid configuration");
  });

  test("returns undefined and logs a missing token for valid configuration", async () => {
    const dir = tempDir();
    const emptyPath = tempDir();
    const tokenEnv = "TEST_GH_TOKEN_MISSING";
    const originalToken = process.env[tokenEnv];
    const originalPath = process.env.PATH;
    delete process.env[tokenEnv];
    process.env.PATH = emptyPath;
    const ctx = {
      location: { directory: dir, project: { id: "p", canonical: dir } },
      options: {
        repo: "o/r",
        rules: [{ on: "issue", label: "building", agent: "builder" }],
        tokenEnv,
      },
      storage: {
        get() {
          throw new Error("storage should not be touched");
        },
        set() {
          throw new Error("storage should not be touched");
        },
      },
      agent: {
        list() {
          throw new Error("agent should not be touched");
        },
      },
      session: {
        get() {
          throw new Error("session should not be touched");
        },
      },
    };
    const captured = captureConsoleError();
    try {
      const cleanup = await plugin.setup(ctx as never);
      expect(cleanup).toBeUndefined();
    } finally {
      captured.restore();
      if (originalToken === undefined) delete process.env[tokenEnv];
      else process.env[tokenEnv] = originalToken;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    expect(captured.lines).toHaveLength(1);
    expect(captured.lines[0]).toContain("[github-triggers] no GitHub token found");
  });
});

describe("worktreeName", () => {
  test("is readable, bounded and safe for a directory name", () => {
    const r = rule({ agent: "builder" });
    expect(worktreeName(r, issue(12, []))).toBe("gh-issue-12-builder");
    expect(worktreeName(r, pr(12, []))).toBe("gh-pr-12-builder");
  });

  test("cleans unusual agent names and truncates very long ones", () => {
    const r = rule({ agent: "my agent/with spaces!!" });
    const name = worktreeName(r, issue(3, []));
    expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(name).toContain("gh-issue-3-");
    expect(worktreeName(rule({ agent: "a".repeat(200) }), issue(123456, [])).length).toBeLessThanOrEqual(60);
  });
});

describe("applyExecutionEvent", () => {
  test("tracks starts and clears on every terminal event, ignoring malformed events", () => {
    const live = new Set<string>();
    applyExecutionEvent(live, { type: "session.execution.started", data: { sessionID: "ses_1" } });
    expect([...live]).toEqual(["ses_1"]);
    applyExecutionEvent(live, { type: "session.execution.started", data: { sessionID: "ses_2" } });
    expect([...live].sort()).toEqual(["ses_1", "ses_2"]);
    applyExecutionEvent(live, { type: "session.execution.failed", data: { sessionID: "ses_1" } });
    expect([...live]).toEqual(["ses_2"]);
    applyExecutionEvent(live, { type: "session.execution.succeeded", data: { sessionID: "ses_2" } });
    expect([...live]).toEqual([]);
    live.add("ses_3");
    applyExecutionEvent(live, { type: "session.execution.interrupted", data: { sessionID: "ses_3" } });
    expect([...live]).toEqual([]);
    applyExecutionEvent(live, { type: "session.created", data: { sessionID: "ses_4" } });
    applyExecutionEvent(live, { type: "session.execution.started", data: {} });
    applyExecutionEvent(live, { type: "session.execution.started", data: { sessionID: 5 } });
    applyExecutionEvent(live, { type: "session.execution.started", data: null });
    applyExecutionEvent(live, null);
    applyExecutionEvent(live, "nope");
    expect([...live]).toEqual([]);
  });
});
