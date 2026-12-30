import type { Item, Rule } from "../src/types.ts";
import { normalizeConfig } from "../src/config.ts";
import type { Config } from "../src/types.ts";

export function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: "issue-building-builder",
    on: "issue",
    label: "building",
    without: [],
    agent: "builder",
    worktree: false,
    includeDrafts: false,
    includeForks: false,
    ...over,
  };
}

export function issue(number: number, labels: string[], over: Partial<Item> = {}): Item {
  return {
    kind: "issue",
    number,
    title: `Issue ${number}`,
    url: `https://github.com/o/r/issues/${number}`,
    labels,
    state: "open",
    ...over,
  };
}

export function pr(number: number, labels: string[], over: Partial<Item> = {}): Item {
  return {
    kind: "pull_request",
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    labels,
    state: "open",
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    headRef: "feature",
    fork: false,
    draft: false,
    ...over,
  };
}

export function config(over: Record<string, unknown> = {}): Config {
  return normalizeConfig({
    repo: "o/r",
    rules: [{ on: "issue", label: "building", agent: "builder" }],
    ...over,
  });
}
