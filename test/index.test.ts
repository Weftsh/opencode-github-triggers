import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCanonicalLocation, isSessionRunning, toMillis, worktreeName } from "../src/index.ts";
import { issue, pr, rule } from "./helpers.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "github-triggers-")));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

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
    expect(toMillis(undefined)).toBeUndefined();
    expect(toMillis(null)).toBeUndefined();
    expect(toMillis("not a date")).toBeUndefined();
    expect(toMillis({})).toBeUndefined();
    expect(toMillis(Number.NaN)).toBeUndefined();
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
