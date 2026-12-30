import { describe, expect, test } from "bun:test";
import { hasStopLabel, ruleMatches, runKey } from "../src/match.ts";
import { issue, pr, rule } from "./helpers.ts";

describe("ruleMatches", () => {
  test("needs the label, the right kind and an open item", () => {
    const r = rule();
    expect(ruleMatches(r, issue(1, ["building"]))).toBe(true);
    expect(ruleMatches(r, issue(1, ["building", "urgent"]))).toBe(true);
    expect(ruleMatches(r, issue(1, ["bug"]))).toBe(false);
    expect(ruleMatches(r, issue(1, ["building"], { state: "closed" }))).toBe(false);
    expect(ruleMatches(r, pr(1, ["building"]))).toBe(false);
  });

  test("without labels veto a match", () => {
    const r = rule({ on: "pull_request", label: "needs-qa", without: ["needs-fix", "hold"], agent: "qa" });
    expect(ruleMatches(r, pr(2, ["needs-qa"]))).toBe(true);
    expect(ruleMatches(r, pr(2, ["needs-qa", "needs-fix"]))).toBe(false);
    expect(ruleMatches(r, pr(2, ["needs-qa", "hold"]))).toBe(false);
  });

  test("draft pull requests are skipped unless included", () => {
    const draft = pr(3, ["needs-qa"], { draft: true });
    expect(ruleMatches(rule({ on: "pull_request", label: "needs-qa", agent: "qa" }), draft)).toBe(false);
    expect(
      ruleMatches(rule({ on: "pull_request", label: "needs-qa", agent: "qa", includeDrafts: true }), draft),
    ).toBe(true);
  });

  test("fork pull requests are skipped unless included", () => {
    const fork = pr(4, ["needs-qa"], { fork: true });
    expect(ruleMatches(rule({ on: "pull_request", label: "needs-qa", agent: "qa" }), fork)).toBe(false);
    expect(
      ruleMatches(rule({ on: "pull_request", label: "needs-qa", agent: "qa", includeForks: true }), fork),
    ).toBe(true);
  });

  test("draft and fork flags only apply to pull requests", () => {
    const r = rule();
    expect(ruleMatches(r, issue(1, ["building"], { draft: true, fork: true }))).toBe(true);
  });
});

describe("runKey and hasStopLabel", () => {
  test("keys separate rules, kinds and numbers", () => {
    expect(runKey("a", issue(1, []))).toBe("a/issue/1");
    expect(runKey("a", pr(1, []))).toBe("a/pull_request/1");
    expect(runKey("b", issue(1, []))).not.toBe(runKey("a", issue(1, [])));
  });

  test("stop label blocks when present on any open item", () => {
    expect(hasStopLabel([issue(1, ["stop-all"]), pr(2, [])], "stop-all")).toBe(true);
    expect(hasStopLabel([pr(2, ["stop-all"])], "stop-all")).toBe(true);
    expect(hasStopLabel([issue(1, ["stop-all"], { state: "closed" })], "stop-all")).toBe(false);
    expect(hasStopLabel([issue(1, ["stop-all"])], false)).toBe(false);
  });
});
