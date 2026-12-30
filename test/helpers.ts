import type { Item, Rule } from "../src/types.ts";
import type { TimerHandle, Timers } from "../src/engine.ts";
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

/** Let pending promise callbacks run without depending on wall-clock time. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface Scheduled {
  fn: () => void;
  at: number;
  cleared: boolean;
}

export interface FakeTimers extends Timers {
  advance(ms: number): void;
  pending(): number;
}

/** Deterministic timers for engine tests: advance() fires everything that came due. */
export function fakeTimers(start = 0): FakeTimers {
  let now = start;
  const queue: Scheduled[] = [];
  return {
    set(fn, ms) {
      const entry: Scheduled = { fn, at: now + ms, cleared: false };
      queue.push(entry);
      const handle: TimerHandle = {
        unref() {},
      };
      (handle as TimerHandle & { entry?: Scheduled }).entry = entry;
      return handle;
    },
    clear(handle) {
      const entry = (handle as TimerHandle & { entry?: Scheduled }).entry;
      if (entry) entry.cleared = true;
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = queue.filter((entry) => !entry.cleared && entry.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) return;
        due.cleared = true;
        due.fn();
      }
    },
    pending() {
      return queue.filter((entry) => !entry.cleared).length;
    },
  };
}
