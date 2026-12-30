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

  test("rejects non-finite, negative and non-string/number values", () => {
    expect(parseDurationMs(Number.NaN)).toBeUndefined();
    expect(parseDurationMs(Infinity)).toBeUndefined();
    expect(parseDurationMs(-Infinity)).toBeUndefined();
    expect(parseDurationMs(-5)).toBeUndefined();
    expect(parseDurationMs("-5s")).toBeUndefined();
    expect(parseDurationMs(undefined)).toBeUndefined();
    expect(parseDurationMs(null)).toBeUndefined();
    expect(parseDurationMs(true)).toBeUndefined();
    expect(parseDurationMs({})).toBeUndefined();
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
    expect(c.jobHook).toBe(false);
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
    expect(normalizeConfig({ ...base, webhook: { port: 65535 } }).webhook).toMatchObject({ port: 65535 });
  });

  test("treats labels case-insensitively for without and stopLabel checks", () => {
    expect(() =>
      normalizeConfig({
        repo: "o/r",
        rules: [{ on: "issue", label: "building", agent: "builder", without: ["BUILDING"] }],
      }),
    ).toThrow(ConfigError);
    expect(() =>
      normalizeConfig({
        repo: "o/r",
        rules: [{ on: "issue", label: "building", agent: "builder", without: ["BUILDING"] }],
      }),
    ).toThrow(/must not contain the rule's own label/);

    expect(() =>
      normalizeConfig({
        repo: "o/r",
        stopLabel: "Stop-All",
        rules: [{ on: "issue", label: "STOP-ALL", agent: "builder" }],
      }),
    ).toThrow(/must not be the same as stopLabel/);

    const c = normalizeConfig({
      repo: "o/r",
      stopLabel: false,
      rules: [{ on: "issue", label: "stop-all", agent: "builder" }],
    });
    expect(c.stopLabel).toBe(false);
    expect(c.rules[0].label).toBe("stop-all");
  });

  test("de-duplicates without labels case-insensitively, keeping first spelling", () => {
    const c = normalizeConfig({
      ...base,
      rules: [
        {
          on: "issue",
          label: "building",
          agent: "builder",
          without: ["Needs-Fix", "needs-fix", "HOLD", "hold"],
        },
      ],
    });
    expect(c.rules[0].without).toEqual(["Needs-Fix", "HOLD"]);
    expect(c.rules[0].id).toBe("issue-building-builder-without-needs-fix-hold");
  });

  test("validates apiBase: https by default, loopback http allowed", () => {
    expect(normalizeConfig(base).apiBase).toBe("https://api.github.com");
    expect(normalizeConfig({ ...base, apiBase: "https://ghe.example.com/api/v3///" }).apiBase).toBe(
      "https://ghe.example.com/api/v3",
    );
    expect(normalizeConfig({ ...base, apiBase: "http://127.0.0.1:1234" }).apiBase).toBe("http://127.0.0.1:1234");
    expect(normalizeConfig({ ...base, apiBase: "http://localhost:1234/" }).apiBase).toBe("http://localhost:1234");
    expect(normalizeConfig({ ...base, apiBase: "http://[::1]:1234" }).apiBase).toBe("http://[::1]:1234");
  });

  test("caps poll durations at 24 hours", () => {
    expect(normalizeConfig({ ...base, poll: "24h" }).pollMs).toBe(86_400_000);
    expect(normalizeConfig({ ...base, poll: false }).pollMs).toBe(false);
    expect(() => normalizeConfig({ ...base, poll: "25h" })).toThrow(/at most 24 hours/);
    expect(() => normalizeConfig({ ...base, poll: 90_000 })).toThrow(/at most 24 hours/);
  });

  test("validates prompts and preserves valid text verbatim", () => {
    const prompt = "  Build carefully.\n\nKeep details.  ";
    const c = normalizeConfig({
      ...base,
      rules: [{ on: "issue", label: "building", agent: "builder", prompt }],
    });
    expect(c.rules[0].prompt).toBe(prompt);
  });

  test("stopLabel null disables like false", () => {
    const c = normalizeConfig({ ...base, stopLabel: null });
    expect(c.stopLabel).toBe(false);
    const same = normalizeConfig({
      repo: "o/r",
      stopLabel: null,
      rules: [{ on: "issue", label: "stop-all", agent: "builder" }],
    });
    expect(same.stopLabel).toBe(false);
  });

  test("accepts a custom tokenEnv", () => {
    expect(normalizeConfig({ ...base, tokenEnv: "MY_GITHUB_TOKEN" }).tokenEnv).toBe("MY_GITHUB_TOKEN");
    expect(normalizeConfig({ ...base, tokenEnv: "  MY_TOKEN  " }).tokenEnv).toBe("MY_TOKEN");
  });

  test("derived ids stay non-empty and valid for symbol-only names", () => {
    const c = normalizeConfig({
      repo: "o/r",
      rules: [
        { on: "issue", label: "!!!", agent: "???" },
        { on: "pull_request", label: "---", agent: "***" },
      ],
    });
    expect(c.rules.map((r) => r.id)).toEqual(["issue-x-x", "pr-x-x"]);
    for (const r of c.rules) {
      expect(r.id.length).toBeGreaterThan(0);
      expect(r.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    }
  });

  test("normalises the jobHook block and applies defaults", () => {
    expect(normalizeConfig({ ...base, jobHook: { url: "http://127.0.0.1:4200/jobs" } }).jobHook).toEqual({
      url: "http://127.0.0.1:4200/jobs",
      tokenEnv: "FACTORY_HOOK_TOKEN",
      timeoutMs: 10_000,
    });
    expect(
      normalizeConfig({
        ...base,
        jobHook: {
          url: "https://factory.example/hook",
          tokenEnv: "MY_HOOK_TOKEN",
          timeoutMs: 120_000,
        },
      }).jobHook,
    ).toEqual({
      url: "https://factory.example/hook",
      tokenEnv: "MY_HOOK_TOKEN",
      timeoutMs: 120_000,
    });
    expect(normalizeConfig({ ...base, jobHook: { url: "http://localhost/hook", timeoutMs: 100 } }).jobHook).toMatchObject({
      timeoutMs: 100,
    });
    expect(normalizeConfig({ ...base, jobHook: false }).jobHook).toBe(false);
  });

  test("rejects bad jobHook input with a specific message", () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ url: "" }, /jobHook\.url must be a non-empty string/],
      [{ url: "not a url" }, /jobHook\.url must be an absolute http\(s\) URL/],
      [{ url: "ftp://example.com/hook" }, /jobHook\.url must be an absolute http\(s\) URL/],
      [{ url: "http://example.com/hook", nope: true }, /unknown option "nope"/],
      [{ url: "http://example.com/hook", tokenEnv: "" }, /jobHook\.tokenEnv must be a non-empty string/],
      [{ url: "http://example.com/hook", timeoutMs: 99 }, /jobHook\.timeoutMs must be a whole number between 100 and 120000/],
      [{ url: "http://example.com/hook", timeoutMs: 120_001 }, /jobHook\.timeoutMs must be a whole number between 100 and 120000/],
      [{ url: "http://example.com/hook", timeoutMs: 100.5 }, /jobHook\.timeoutMs must be a whole number between 100 and 120000/],
      [{ url: "http://example.com/hook", timeoutMs: "1000" }, /jobHook\.timeoutMs must be a whole number between 100 and 120000/],
      ["http://example.com/hook", /jobHook must be an object/],
      [null, /jobHook must be an object/],
    ];
    for (const [jobHook, pattern] of cases) {
      expect(() => normalizeConfig({ ...base, jobHook })).toThrow(ConfigError);
      expect(() => normalizeConfig({ ...base, jobHook })).toThrow(pattern);
    }
  });

  test("rejects bad input with a specific message", () => {
    const cases: Array<[unknown, RegExp]> = [
      [undefined, /no options/],
      [null, /no options/],
      ["hi", /options must be an object/],
      [{}, /repo must be a non-empty string/],
      [{ repo: "nope", rules: base.rules }, /owner\/name/],
      [{ repo: "o/r" }, /rules must be a non-empty array/],
      [{ repo: "o/r", rules: [] }, /rules must be a non-empty array/],
      [{ repo: "o/r", rules: base.rules, bogus: 1 }, /unknown option "bogus"/],
      [{ repo: "o/r", rules: [{ on: "discussion", label: "x", agent: "y" }] }, /on must be "issue" or "pull_request"/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "   ", agent: "y" }] }, /label must be a non-empty string/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x" }] }, /agent must be a non-empty string/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", color: "red" }] }, /unknown option "color"/],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", without: "z" }] }, /without must be an array/],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", without: ["   "] }] },
        /without\[0\] must be a non-empty string/,
      ],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", without: ["x"] }] }, /must not contain the rule's own label/],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "building", agent: "y", without: ["BUILDING"] }] },
        /must not contain the rule's own label/,
      ],
      [{ repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", prompt: "" }] }, /prompt must be a non-empty string/],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", prompt: "   \n\t" }] },
        /prompt must be a non-empty string/,
      ],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", prompt: 42 }] },
        /prompt must be a non-empty string/,
      ],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", worktree: "yes" }] },
        /worktree must be true or false/,
      ],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", includeDrafts: 1 }] },
        /includeDrafts must be true or false/,
      ],
      [
        { repo: "o/r", rules: [{ on: "issue", label: "x", agent: "y", includeForks: "true" }] },
        /includeForks must be true or false/,
      ],
      [{ ...base, worktree: "yes" }, /worktree must be true or false/],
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
      [
        {
          repo: "o/r",
          rules: [
            { on: "issue", label: "x", agent: "y" },
            { on: "issue", label: "z", agent: "y", id: "issue-x-y" },
          ],
        },
        /used by another rule/,
      ],
      [
        {
          repo: "o/r",
          stopLabel: "stop-all",
          rules: [{ on: "issue", label: "STOP-ALL", agent: "y" }],
        },
        /must not be the same as stopLabel/,
      ],
      [{ ...base, poll: "1s" }, /at least 5 seconds/],
      [{ ...base, poll: "sometimes" }, /poll must be a duration/],
      [{ ...base, poll: "25h" }, /at most 24 hours/],
      [{ ...base, poll: 90_000 }, /at most 24 hours/],
      [{ ...base, maxConcurrent: 0 }, /whole number of at least 1/],
      [{ ...base, maxConcurrent: 1.5 }, /whole number of at least 1/],
      [{ ...base, maxConcurrent: "2" }, /whole number of at least 1/],
      [{ ...base, existing: "maybe" }, /existing must be "ignore" or "trigger"/],
      [{ ...base, stopLabel: "" }, /stopLabel must be a non-empty string/],
      [{ ...base, stopLabel: true }, /stopLabel must be a non-empty string/],
      [{ ...base, tokenEnv: "" }, /tokenEnv must be a non-empty string/],
      [{ ...base, tokenEnv: 123 }, /tokenEnv must be a non-empty string/],
      [{ ...base, apiBase: "http://example.com" }, /must use https/],
      [{ ...base, apiBase: "not a url" }, /apiBase must be a URL/],
      [{ ...base, apiBase: 123 }, /apiBase must be a non-empty string/],
      [{ ...base, apiBase: "   " }, /apiBase must be a non-empty string/],
      [{ ...base, webhook: true }, /webhook must be an object/],
      [{ ...base, webhook: { port: 0 } }, /webhook.port/],
      [{ ...base, webhook: { port: 1.5 } }, /webhook.port/],
      [{ ...base, webhook: { port: -1 } }, /webhook.port/],
      [{ ...base, webhook: { port: 65536 } }, /webhook.port/],
      [{ ...base, webhook: { port: "4100" } }, /webhook.port/],
      [{ ...base, webhook: { port: Number.NaN } }, /webhook.port/],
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
