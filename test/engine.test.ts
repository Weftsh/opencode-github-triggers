import { describe, expect, test } from "bun:test";
import { Engine, validState, type EngineDeps, type LogLevel, type Timers } from "../src/engine.ts";
import type { Item, RunRecord, StartJob, StartResult, State } from "../src/types.ts";
import { emptyState } from "../src/types.ts";
import { config, fakeTimers, flush, issue, pr } from "./helpers.ts";

const T = 1000;

function state(runs: Record<string, RunRecord> = {}, initialized = true, orphans?: string[]): State {
  return orphans ? { version: 1, initialized, runs, orphans } : { version: 1, initialized, runs };
}

function started(ruleId: string, item: Item, sha = "", sessionID = "ses_1"): RunRecord {
  return {
    rule: ruleId,
    kind: item.kind,
    number: item.number,
    agent: "builder",
    sha: item.kind === "pull_request" ? (sha || item.sha || "") : "",
    status: "started",
    sessionID,
    directory: "/repo",
    at: T,
  };
}

const building = rule(); // issue/1 building/builder
const qa = rule({ id: "pr-needs-qa-qa", on: "pull_request", label: "needs-qa", without: ["needs-fix", "hold"], agent: "qa" });

class MemoryStore {
  saved: State[] = [];
  loads = 0;
  failLoad = false;
  failSave = false;
  constructor(public state: State | undefined) {}
  async load(): Promise<State | undefined> {
    this.loads++;
    if (this.failLoad) throw new Error("storage offline");
    return this.state === undefined ? undefined : structuredClone(this.state);
  }
  async save(state: State): Promise<void> {
    if (this.failSave) throw new Error("disk full");
    this.saved.push(structuredClone(state));
    this.state = structuredClone(state);
  }
}

interface Harness {
  engine: Engine;
  store: MemoryStore;
  logs: Array<{ level: LogLevel; message: string }>;
  started: StartJob[];
  running: Set<string>;
  github: { items: Item[]; fail?: string; calls: number };
}

function harness(over: {
  config?: Record<string, unknown>;
  state?: State;
  items?: Item[];
  start?: (job: StartJob) => Promise<StartResult>;
  isRunning?: (sessionID: string) => Promise<boolean>;
  pollMs?: number | false;
  timers?: Timers;
  now?: () => number;
} = {}): Harness {
  const logs: Harness["logs"] = [];
  const startedJobs: StartJob[] = [];
  const running = new Set<string>();
  const github: Harness["github"] = { items: over.items ?? [], calls: 0 };
  const store = new MemoryStore(over.state);
  const baseConfig = config({ poll: false, ...over.config });
  if (over.pollMs !== undefined) baseConfig.pollMs = over.pollMs;
  const deps: EngineDeps = {
    config: baseConfig,
    github: {
      async listOpenItems() {
        github.calls++;
        if (github.fail) throw new Error(github.fail);
        return structuredClone(github.items);
      },
    },
    store,
    runner: {
      async isRunning(sessionID) {
        if (over.isRunning) return over.isRunning(sessionID);
        return running.has(sessionID);
      },
      async start(job) {
        startedJobs.push(job);
        if (over.start) return over.start(job);
        return { sessionID: "ses_new", directory: job.rule.worktree ? "/wt" : "/repo" };
      },
    },
    now: over.now ?? (() => T),
    log: (level, message) => logs.push({ level, message }),
  };
  if (over.timers) deps.timers = over.timers;
  return { engine: new Engine(deps), store, logs, started: startedJobs, running, github };
}

// `rule` is imported from helpers through the line below, kept local for readability above.
import { rule } from "./helpers.ts";

describe("validState", () => {
  test("accepts a well-formed document", () => {
    expect(validState(emptyState())).toBe(true);
    expect(validState(state({ "issue-building-builder/issue/1": started(building.id, issue(1, ["building"])) }))).toBe(true);
    expect(validState(state({}, true, ["ses_1"]))).toBe(true);
  });

  test("rejects bad shapes and entries", () => {
    const bad: unknown[] = [
      undefined,
      null,
      [],
      {},
      { version: 2, initialized: true, runs: {} },
      { version: 1, initialized: "yes", runs: {} },
      { version: 1, initialized: true, runs: [] },
      { version: 1, initialized: true, runs: null },
      { version: 1, initialized: true, runs: { x: null } },
      { version: 1, initialized: true, runs: { x: "y" } },
      { version: 1, initialized: true, runs: { x: { ...started(building.id, issue(1, [])), status: "weird" } } },
      { version: 1, initialized: true, runs: { x: { ...started(building.id, issue(1, [])), kind: "discussion" } } },
      { version: 1, initialized: true, runs: { x: { ...started(building.id, issue(1, [])), number: 1.5 } } },
      { version: 1, initialized: true, runs: { x: { ...started(building.id, issue(1, [])), sessionID: 5 } } },
      { version: 1, initialized: true, runs: {}, orphans: "ses_1" },
      { version: 1, initialized: true, runs: {}, orphans: [1] },
    ];
    for (const value of bad) expect(validState(value)).toBe(false);
  });
});

describe("Engine startup and adoption", () => {
  test("first poll with existing: ignore records matches without starting them and saves", async () => {
    const h = harness({ items: [issue(5, ["building"])] });
    await h.engine.start();
    expect(h.started).toEqual([]);
    expect(h.store.saved).toHaveLength(1);
    expect(h.store.state!.initialized).toBe(true);
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({ status: "skipped", at: T });
    await h.engine.stop();
  });

  test("existing: trigger starts backlog items on the first poll", async () => {
    const h = harness({
      items: [issue(5, ["building"])],
      config: { existing: "trigger" },
      start: async () => ({ sessionID: "ses_1", directory: "/repo" }),
    });
    await h.engine.start();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.item.number).toBe(5);
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({
      status: "started",
      sessionID: "ses_1",
      directory: "/repo",
    });
    expect(h.logs.some((l) => l.message.includes("started builder for issue #5 as ses_1 in /repo"))).toBe(true);
    await h.engine.stop();
  });

  test("state is loaded once across polls and persists between engine instances", async () => {
    const first = harness({ items: [issue(5, ["building"])], config: { existing: "trigger" } });
    await first.engine.start();
    await first.engine.poll("again");
    await first.engine.stop();
    expect(first.store.loads).toBe(1);

    const second = harness({ items: [issue(5, ["building"])], state: first.store.state });
    await second.engine.start();
    await second.engine.stop();
    expect(second.started).toEqual([]);
  });

  test("a corrupt saved state is discarded and initialised again", async () => {
    for (const corrupt of [{ nope: true }, { version: 1, initialized: true, runs: { x: null } }]) {
      const h = harness({ items: [issue(1, ["building"])], state: corrupt as unknown as State });
      await h.engine.start();
      await h.engine.stop();
      expect(h.logs.some((l) => l.level === "warn" && l.message.includes("starting fresh"))).toBe(true);
      expect(h.store.state!.version).toBe(1);
      expect(h.store.state!.initialized).toBe(true);
    }
  });

  test("a failed state load is retried on the next poll and never overwrites saved history", async () => {
    const saved = state({ "issue-building-builder/issue/1": started("issue-building-builder", issue(1, ["building"]), "", "ses_existing") });
    const h = harness({ items: [issue(1, ["building"]), issue(2, ["building"])], state: saved, config: { existing: "trigger" } });
    h.store.failLoad = true;
    await h.engine.start();
    expect(h.github.calls).toBe(0);
    expect(h.store.saved).toHaveLength(0);
    expect(h.logs.some((l) => l.level === "warn" && l.message.includes("will retry"))).toBe(true);

    h.store.failLoad = false;
    await h.engine.poll("retry");
    await h.engine.stop();
    expect(h.started.map((j) => j.item.number)).toEqual([2]);
    expect(h.store.state!.runs["issue-building-builder/issue/1"]).toMatchObject({
      status: "started",
      sessionID: "ses_existing",
    });
    expect(h.store.state!.runs["issue-building-builder/issue/2"]).toMatchObject({ status: "started" });
  });
});

describe("Engine polling", () => {
  test("a GitHub failure logs an error and leaves state uninitialised", async () => {
    const h = harness({ items: [issue(1, ["building"])] });
    h.github.fail = "GitHub API 500";
    await h.engine.start();
    await h.engine.stop();
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("GitHub API 500"))).toBe(true);
    expect(h.store.state).toBeUndefined();
  });

  test("an unexpected error inside a poll is caught, logged and does not stop later polls", async () => {
    let broken = true;
    const h = harness({
      items: [issue(5, ["building"])],
      config: { existing: "trigger" },
      now: () => {
        if (broken) throw new Error("clock broke");
        return T;
      },
    });
    await h.engine.start();
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("failed unexpectedly: clock broke"))).toBe(true);
    broken = false;
    await h.engine.poll("after");
    await h.engine.stop();
    expect(h.started).toHaveLength(1);
  });

  test("a failed start is recorded, logged and not retried on the next poll", async () => {
    const h = harness({
      items: [issue(5, ["building"])],
      config: { existing: "trigger" },
      start: async () => {
        throw new Error('agent "builder" is not configured');
      },
    });
    await h.engine.start();
    await h.engine.poll("second");
    await h.engine.stop();
    expect(h.started).toHaveLength(1);
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({ status: "failed" });
    expect(h.logs.filter((l) => l.level === "error" && l.message.includes("could not start builder for issue #5"))).toHaveLength(1);
  });

  test("a prompt failure surfaces as a failed start", async () => {
    const h = harness({
      items: [issue(5, ["building"])],
      config: { existing: "trigger" },
      start: async () => {
        throw new Error("sending the prompt failed: model missing");
      },
    });
    await h.engine.start();
    await h.engine.stop();
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({ status: "failed" });
    expect(h.store.state!.runs["issue-building-builder/issue/5"]!.sessionID).toBeUndefined();
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("model missing"))).toBe(true);
  });

  test("a failed save is retried on the next poll and keeps the started record", async () => {
    const h = harness({ items: [issue(5, ["building"])], config: { existing: "trigger" } });
    h.store.failSave = true;
    await h.engine.start();
    expect(h.started).toHaveLength(1);
    expect(h.store.state).toBeUndefined();
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("could not save state"))).toBe(true);

    h.store.failSave = false;
    await h.engine.poll("retry save");
    await h.engine.stop();
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({
      status: "started",
      sessionID: "ses_new",
    });
    expect(h.started).toHaveLength(1);
  });

  test("a save failure after the session starts never turns the record into failed", async () => {
    let failAfterStart = false;
    const h = harness({
      items: [issue(5, ["building"])],
      config: { existing: "trigger" },
      start: async () => {
        failAfterStart = true;
        return { sessionID: "ses_9", directory: "/repo" };
      },
    });
    const original = h.store.save.bind(h.store);
    h.store.save = async (s) => {
      if (failAfterStart) throw new Error("disk full");
      await original(s);
    };
    await h.engine.start();
    await h.engine.stop();
    expect(h.engine.getState().runs["issue-building-builder/issue/5"]).toMatchObject({
      status: "started",
      sessionID: "ses_9",
    });
  });

  test("capacity counts only sessions that report busy", async () => {
    const stateWithOld: State = {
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
          directory: "/repo",
          at: 1,
        },
      },
    };
    let busy = true;
    const calls: string[] = [];
    const h = harness({
      items: [issue(1, ["building"]), issue(2, ["building"]), issue(3, ["building"])],
      state: stateWithOld,
      config: { maxConcurrent: 2 },
      isRunning: async (sessionID) => {
        calls.push(sessionID);
        return busy;
      },
    });
    await h.engine.start();
    expect(calls).toEqual(["ses_old"]);
    expect(h.started.map((j) => j.item.number)).toEqual([2]);

    busy = false;
    await h.engine.poll("after finish");
    await h.engine.stop();
    expect(h.started.map((j) => j.item.number)).toEqual([2, 3]);
    expect(calls).toContain("ses_new");
  });

  test("an isRunning error is logged as a warning and does not count as running", async () => {
    const stateWithOld = state({
      "issue-building-builder/issue/1": started("issue-building-builder", issue(1, ["building"]), "", "ses_old"),
    });
    const h = harness({
      items: [issue(2, ["building"])],
      state: stateWithOld,
      config: { maxConcurrent: 1 },
      isRunning: async () => {
        throw new Error("session lookup exploded");
      },
    });
    await h.engine.start();
    await h.engine.stop();
    expect(h.logs.some((l) => l.level === "warn" && l.message.includes("could not read session ses_old"))).toBe(true);
    expect(h.started.map((j) => j.item.number)).toEqual([2]);
  });

  test("a shared session id is checked once per poll", async () => {
    const checks: string[] = [];
    const runs = {
      "a/issue/1": { ...started("a", issue(1, ["building"]), "", "ses_same") },
      "b/issue/1": { ...started("b", issue(1, ["building"]), "", "ses_same") },
    };
    const h = harness({
      items: [],
      state: state(runs),
      isRunning: async (id) => {
        checks.push(id);
        return true;
      },
    });
    await h.engine.start();
    await h.engine.stop();
    expect(checks).toEqual(["ses_same"]);
  });

  test("a running session whose record was deleted keeps counting toward capacity until idle", async () => {
    const records = {
      "issue-building-builder/issue/1": started("issue-building-builder", issue(1, ["building"]), "", "ses_A"),
    };
    const h = harness({
      items: [issue(2, ["building"])], // issue 1 lost its label, issue 2 wants to start
      state: state(records),
      config: { maxConcurrent: 1 },
    });
    h.running.add("ses_A");

    await h.engine.start();
    expect(h.started).toEqual([]);
    expect(h.store.state!.runs).toEqual({});
    expect(h.store.state!.orphans).toEqual(["ses_A"]);

    // A restart still sees the orphan and keeps blocking.
    const restarted = harness({
      items: [issue(2, ["building"])],
      state: h.store.state,
      config: { maxConcurrent: 1 },
    });
    restarted.running.add("ses_A");
    await restarted.engine.start();
    expect(restarted.started).toEqual([]);
    expect(restarted.store.state!.orphans).toEqual(["ses_A"]);

    restarted.running.delete("ses_A");
    await restarted.engine.poll("orphan finished");
    await restarted.engine.stop();
    expect(restarted.started.map((j) => j.item.number)).toEqual([2]);
    expect(restarted.store.state!.orphans).toBeUndefined();
  });

  test("a GitHub wake during an in-flight poll is folded into one follow-up poll", async () => {
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const logs: Array<{ level: LogLevel; message: string }> = [];
    const engine = new Engine({
      config: config({ poll: false, existing: "trigger" }),
      github: {
        async listOpenItems() {
          calls++;
          if (calls === 1) {
            enter();
            await gate;
          }
          return [];
        },
      },
      store: new MemoryStore(undefined),
      runner: {
        async isRunning() {
          return false;
        },
        async start() {
          return { sessionID: "s", directory: "/repo" };
        },
      },
      now: () => 1,
      log: (level, message) => logs.push({ level, message }),
    });
    const startup = engine.start();
    await entered;
    engine.wake("one");
    engine.wake("two");
    engine.wake("three");
    release();
    await startup;
    await engine.stop();
    expect(calls).toBe(2);
  });

  test("the timer fires polls and reschedules, and stop cancels it and ignores later wakes", async () => {
    const timers = fakeTimers();
    const h = harness({ items: [issue(5, ["building"])], config: { existing: "trigger" }, pollMs: 1000, timers });
    await h.engine.start();
    expect(h.github.calls).toBe(1);
    expect(timers.pending()).toBe(1);

    timers.advance(999);
    await flush();
    expect(h.github.calls).toBe(1);
    timers.advance(1);
    await flush();
    expect(h.github.calls).toBe(2);
    expect(timers.pending()).toBe(1);

    await h.engine.stop();
    expect(timers.pending()).toBe(0);

    h.github.items.push(issue(6, ["building"]));
    h.engine.wake("late");
    await flush();
    expect(h.github.calls).toBe(2);
    expect(h.started.map((j) => j.item.number)).toEqual([5]);

    timers.advance(10_000);
    await flush();
    expect(h.github.calls).toBe(2);
  });

  test("removing the label clears the record so re-adding it starts again", async () => {
    const h = harness({ items: [issue(5, ["building"])], config: { existing: "trigger" } });
    await h.engine.start();
    h.github.items = [issue(5, ["bug"])];
    await h.engine.poll("removed");
    expect(h.store.state!.runs).toEqual({});
    h.github.items = [issue(5, ["building"])];
    await h.engine.poll("re-added");
    await h.engine.stop();
    expect(h.started).toHaveLength(2);
  });

  test("a pull request head change reruns a rule only after the previous session stops", async () => {
    const h = harness({
      items: [pr(8, ["needs-qa"], { sha: "a".repeat(40) })],
      config: {
        existing: "trigger",
        maxConcurrent: 2,
        rules: [{ on: "pull_request", label: "needs-qa", agent: "qa" }],
      },
      start: async (job) => ({ sessionID: job.previous ? "ses_new" : "ses_old", directory: "/repo" }),
    });
    h.running.add("ses_old");

    await h.engine.start();
    expect(h.started).toHaveLength(1);

    h.github.items = [pr(8, ["needs-qa"], { sha: "b".repeat(40) })];
    await h.engine.poll("new head while running");
    expect(h.started).toHaveLength(1);

    h.running.delete("ses_old");
    await h.engine.poll("new head after finish");
    expect(h.started).toHaveLength(2);
    expect(h.started[1]!.previous?.sessionID).toBe("ses_old");
    expect(h.store.state!.runs["pr-needs-qa-qa/pull_request/8"]).toMatchObject({
      status: "started",
      sha: "b".repeat(40),
      sessionID: "ses_new",
    });
    await h.engine.stop();
  });

  test("an empty state round-trips as the same doc key", async () => {
    const h = harness({ state: emptyState(), items: [] });
    await h.engine.start();
    await h.engine.stop();
    expect(h.store.state).toEqual({ version: 1, initialized: true, runs: {} });
  });
});

describe("Engine stop", () => {
  test("stop waits for an in-flight poll to settle before cleanup returns", async () => {
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const engine = new Engine({
      config: config({ poll: false, existing: "trigger" }),
      github: {
        async listOpenItems() {
          calls++;
          enter();
          await gate;
          return [];
        },
      },
      store: new MemoryStore(undefined),
      runner: {
        async isRunning() {
          return false;
        },
        async start() {
          return { sessionID: "s", directory: "/repo" };
        },
      },
      now: () => 1,
      log: () => {},
    });
    const startup = engine.start();
    await entered;
    let stopped = false;
    const stopping = engine.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    release();
    await startup;
    await stopping;
    expect(stopped).toBe(true);
    expect(calls).toBe(1);
  });

  test("stop('full') waits for an in-flight poll without using the bounded timer", async () => {
    const timers = fakeTimers();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const engine = new Engine({
      config: config({ poll: false, existing: "trigger" }),
      github: {
        async listOpenItems() {
          enter();
          await gate;
          return [];
        },
      },
      store: new MemoryStore(undefined),
      runner: {
        async isRunning() {
          return false;
        },
        async start() {
          return { sessionID: "s", directory: "/repo" };
        },
      },
      now: () => 1,
      log: () => {},
      timers,
    });
    void engine.start();
    await entered;
    let stopped = false;
    const stopping = engine.stop("full").then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    // Advancing the fake timers does not release a full wait; only the poll finishing does.
    timers.advance(10_000);
    await flush();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  test("stop gives up waiting after its bound when a poll is stuck", async () => {
    const timers = fakeTimers();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const engine = new Engine({
      config: config({ poll: false, existing: "trigger" }),
      github: {
        async listOpenItems() {
          enter();
          await gate;
          return [];
        },
      },
      store: new MemoryStore(undefined),
      runner: {
        async isRunning() {
          return false;
        },
        async start() {
          return { sessionID: "s", directory: "/repo" };
        },
      },
      now: () => 1,
      log: () => {},
      timers,
    });
    void engine.start();
    await entered;
    let stopped = false;
    const stopping = engine.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    timers.advance(2000);
    await stopping;
    expect(stopped).toBe(true);
    release();
    await flush();
  });
});
