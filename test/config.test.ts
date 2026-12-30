import { describe, expect, test } from "bun:test";
import { ConfigError, normalizeConfig, parseDurationMs } from "../src/config.ts";

const base = {
  repo: "Weftsh/mill",
  rules: [{ on: "issue", label: "building", agent: "builder" }],
};

describe("parseDurationMs", () => {
  test("numbers are seconds, strings take a unit and default to seconds", () => {
    expect(parseDurationMs(60)).toBe(60_000);
    expect(parseDurationMs("60")).toBe(60_000);
    expect(parseDurationMs("45s")).toBe(45_000);
    expect(parseDurationMs("2m")).toBe(120_000);
    expect(parseDurationMs("1h")).toBe(3_600_000);
    expect(parseDurationMs("1500ms")).toBe(1500);
    expect(parseDurationMs(" 1.5m ")).toBe(90_000);
  });

  test("false and zero disable; negatives and junk are invalid", () => {
    expect(parseDurationMs(false)).toBe(false);
    expect(parseDurationMs(0)).toBe(false);
    expect(parseDurationMs("0s")).toBe(false);
    expect(parseDurationMs(-1)).toBeUndefined();
    expect(parseDurationMs("soon")).toBeUndefined();
    expect(parseDurationMs("5x")).toBeUndefined();
    expect(parseDurationMs(null)).toBeUndefined();
  });
});

describe("normalizeConfig", () => {
  test("applies documented defaults", () => {
    const c = normalizeConfig(base);
    expect(c.repo).toBe("Weftsh/mill");
    expect(c.pollMs).toBe(60_000);
    expect(c.maxConcurrent).toBe(1);
    expect(c.stopLabel).toBe("stop-all");
    expect(c.existing).toBe("ignore");
    expect(c.webhook).toBe(false);
    expect(c.tokenEnv).toBe("GITHUB_TOKEN");
    expect(c.apiBase).toBe("https://api.github.com");
    expect(c.rules).toEqual([
      {
        id: "issue-building-builder",
        on: "issue",
        label: "building",
        without: [],
        agent: "builder",
        prompt: undefined,
        worktree: false,
        includeDrafts: false,
        includeForks: false,
      },
    ]);
  });

  test("derives readable rule ids and de-duplicates them", () => {
    const c = normalizeConfig({
      ...base,
      rules: [
        { on: "pull_request", label: "needs-qa", without: ["needs-fix", "hold"], agent: "qa" },
        { on: "pull_request", label: "needs-qa", without: ["needs-fix", "hold"], agent: "qa" },
        { on: "issue", label: "Needs Review!", agent: "reviewer", id: "my-rule" },
      ],
    });
    expect(c.rules.map((r) => r.id)).toEqual([
      "pr-needs-qa-qa-without-needs-fix-hold",
      "pr-needs-qa-qa-without-needs-fix-hold-2",
      "my-rule",
    ]);
  });

  test("rule worktree overrides the top-level default", () => {
    const c = normalizeConfig({
      ...base,
      worktree: true,
      rules: [
        { on: "issue", label: "a", agent: "one" },
        { on: "issue", label: "b", agent: "two", worktree: false },
      ],
    });
    expect(c.rules.map((r) => r.worktree)).toEqual([true, false]);
  });

  test("normalises the webhook block", () => {
    const c = normalizeConfig({ ...base, webhook: { port: 4100, path: "/hooks/github/" } });
    expect(c.webhook).toEqual({
      port: 4100,
      host: "127.0.0.1",
      path: "/hooks/github",
      secretEnv: "GITHUB_WEBHOOK_SECRET",
    });
    expect(normalizeConfig({ ...base, webhook: { port: 4100, path: "/" } }).webhook).toMatchObject({ path: "/" });
    expect(normalizeConfig({ ...base, webhook: false }).webhook).toBe(false);
  });

  test("rejects bad input with a specific message", () => {
    const cases: Array<[unknown, RegExp]> = [
      [undefined, /no options/],
      [{}, /repo must be a non-empty string/],
      [{ repo: "nope", rules: base.rules }, /owner\/name/],
      [{ repo: "o/r" }, /rules must be a non-empty array/],
      [{ repo: "o/r", rules: [] }, /rules must be a non-empty array/],
      [{ repo: "o/r", rules: base.rules, bogus: 1 }, /unknown option "bogus"/],
      [{ repo: "o/r", rules: [{ on: "discussion", label: "x", agent: "y" }] }, /on must be "issue" or "pull_request"/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x" }] }, /agent must be a non-empty string/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", color: "red" }] }, /unknown option "color"/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", without: "z" }] }, /without must be an array/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", without: ["x"] }] }, /must not contain the rule's own label/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", id: "bad id" }] }, /may only use letters/],
      [
        {
          repo: "o/r",
          rules: [
            { on: "issue", label: "x", agent: "y", id: "same" },
            { on: "issue", label: "z", agent: "y", id: "same" },
          ],
        },
        /used by another rule/,
      ],
      [{ ...base, poll: "1s" }, /at least 5 seconds/],
      [{ ...base, poll: "sometimes" }, /poll must be a duration/],
      [{ ...base, maxConcurrent: 0 }, /whole number of at least 1/],
      [{ ...base, maxConcurrent: 1.5 }, /whole number of at least 1/],
      [{ ...base, existing: "maybe" }, /existing must be "ignore" or "trigger"/],
      [{ ...base, stopLabel: "" }, /stopLabel must be a non-empty string/],
      [{ ...base, webhook: { port: 0 } }, /webhook.port/],
      [{ ...base, webhook: { port: 4100, path: "github" } }, /webhook.path must start with/],
      [{ ...base, webhook: { port: 4100, nope: true } }, /unknown option "nope"/],
    ];
    for (const [raw, pattern] of cases) {
      expect(() => normalizeConfig(raw)).toThrow(ConfigError);
      expect(() => normalizeConfig(raw)).toThrow(pattern);
    }
  });

  test("keeps stop-all-style labels configurable and allows disabling", () => {
    expect(normalizeConfig({ ...base, stopLabel: "freeze" }).stopLabel).toBe("freeze");
    expect(normalizeConfig({ ...base, stopLabel: false }).stopLabel).toBe(false);
  });
});
