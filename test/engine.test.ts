import { describe, expect, test } from "bun:test";
import { Engine, type EngineDeps, type LogLevel } from "../src/engine.ts";
import type { Config, Item, StartJob, StartResult, State } from "../src/types.ts";
import { emptyState } from "../src/types.ts";
import { config, issue, pr } from "./helpers.ts";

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
  github: { items: Item[]; fail?: string };
}

function harness(over: {
  config?: Record<string, unknown>;
  state?: State;
  items?: Item[];
  start?: (job: StartJob) => Promise<StartResult>;
  isRunning?: (sessionID: string) => Promise<boolean>;
} = {}): Harness {
  const logs: Harness["logs"] = [];
  const started: StartJob[] = [];
  const running = new Set<string>();
  const github: Harness["github"] = { items: over.items ?? [] };
  const store = new MemoryStore(over.state);
  const deps: EngineDeps = {
    config: config({ poll: false, ...over.config }),
    github: {
      async listOpenItems() {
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
        started.push(job);
        if (over.start) return over.start(job);
        return { sessionID: "ses_new", directory: job.rule.worktree ? "/wt" : "/repo" };
      },
    },
    now: () => 1234,
    log: (level, message) => logs.push({ level, message }),
  };
  return { engine: new Engine(deps), store, logs, started, running, github };
}

describe("Engine startup and adoption", () => {
  test("first poll with existing: ignore records matches without starting them and saves", async () => {
    const h = harness({ items: [issue(5, ["building"])] });
    await h.engine.start();
    expect(h.started).toEqual([]);
    expect(h.store.saved).toHaveLength(1);
    expect(h.store.state!.initialized).toBe(true);
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({ status: "skipped", at: 1234 });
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

    // A fresh engine sees the saved record and does not start the same item twice.
    const second = harness({ items: [issue(5, ["building"])], state: first.store.state });
    await second.engine.start();
    await second.engine.stop();
    expect(second.started).toEqual([]);
  });

  test("a corrupt saved state is discarded and initialised again", async () => {
    const h = harness({ items: [issue(1, ["building"])], state: { nope: true } as unknown as State });
    await h.engine.start();
    await h.engine.stop();
    expect(h.logs.some((l) => l.level === "warn" && l.message.includes("starting fresh"))).toBe(true);
    expect(h.store.state!.version).toBe(1);
    expect(h.store.state!.initialized).toBe(true);
  });

  test("a storage load failure starts fresh with a warning", async () => {
    const h = harness({ items: [] });
    h.store.failLoad = true;
    await h.engine.start();
    await h.engine.stop();
    expect(h.logs.some((l) => l.level === "warn" && l.message.includes("storage offline"))).toBe(true);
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

  test("a prompt error still records the started session and warns", async () => {
    const h = harness({
      items: [issue(5, ["building"])],
      config: { existing: "trigger" },
      start: async () => ({ sessionID: "ses_9", directory: "/repo", promptError: "model missing" }),
    });
    await h.engine.start();
    await h.engine.stop();
    expect(h.store.state!.runs["issue-building-builder/issue/5"]).toMatchObject({ status: "started", sessionID: "ses_9" });
    expect(h.logs.some((l) => l.level === "warn" && l.message.includes("model missing"))).toBe(true);
  });

  test("a save failure is logged but does not stop the run from starting", async () => {
    const h = harness({ items: [issue(5, ["building"])], config: { existing: "trigger" } });
    h.store.failSave = true;
    await h.engine.start();
    await h.engine.stop();
    expect(h.started).toHaveLength(1);
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("could not save state"))).toBe(true);
  });

  test("capacity counts only sessions that report busy", async () => {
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
      state,
      config: { maxConcurrent: 2 },
      isRunning: async (sessionID) => {
        calls.push(sessionID);
        return busy;
      },
    });
    await h.engine.start();
    expect(calls).toEqual(["ses_old"]);
    // One slot was busy, so only one new job starts; item 1 has a record and is not restarted.
    expect(h.started.map((j) => j.item.number)).toEqual([2]);

    busy = false;
    await h.engine.poll("after finish");
    await h.engine.stop();
    // ses_old is idle now, so the next free item starts; items 1 and 2 have records.
    expect(h.started.map((j) => j.item.number)).toEqual([2, 3]);
    expect(calls).toContain("ses_new");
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

  test("stop cancels the timer and ignores later wakes", async () => {
    const h = harness({ items: [issue(5, ["building"])], config: { existing: "trigger" } });
    await h.engine.start();
    await h.engine.stop();
    h.engine.wake("late");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.started).toHaveLength(1);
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
