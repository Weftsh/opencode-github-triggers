import { describe, expect, test } from "bun:test";
import { planPoll } from "../src/plan.ts";
import type { Item, RunRecord, State } from "../src/types.ts";
import { emptyState } from "../src/types.ts";
import { issue, pr, rule } from "./helpers.ts";

const T = 1000;

function state(runs: Record<string, RunRecord> = {}, initialized = true): State {
  return { version: 1, initialized, runs };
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
const review = rule({ id: "pr-needs-qa-reviewer", on: "pull_request", label: "needs-qa", without: ["needs-fix", "hold"], agent: "reviewer" });

function plan(over: Partial<Parameters<typeof planPoll>[0]>) {
  return planPoll({
    items: [],
    rules: [building],
    stopLabel: "stop-all",
    existing: "ignore",
    maxConcurrent: 1,
    state: state(),
    running: new Set(),
    now: T,
    ...over,
  });
}

describe("planPoll: first run and adoption", () => {
  test("starts a new match when no record exists", () => {
    const p = plan({ items: [issue(7, ["building"])] });
    expect(p.starts).toHaveLength(1);
    expect(p.starts[0]!.key).toBe("issue-building-builder/issue/7");
    expect(p.starts[0]!.rule.agent).toBe("builder");
    expect(p.starts[0]!.item.number).toBe(7);
    expect(p.initialized).toBe(true);
    expect(p.blocked).toBe(false);
  });

  test("existing: ignore records matches on the first poll without starting them", () => {
    const p = plan({
      items: [issue(7, ["building"]), issue(8, ["building"])],
      existing: "ignore",
      state: emptyState(),
    });
    expect(p.starts).toEqual([]);
    expect(p.skips.map((s) => s.key)).toEqual([
      "issue-building-builder/issue/7",
      "issue-building-builder/issue/8",
    ]);
    expect(p.skips[0]!.record).toMatchObject({ status: "skipped", rule: "issue-building-builder", sha: "" });
    expect(p.initialized).toBe(true);
  });

  test("existing: trigger starts matches on the first poll", () => {
    const p = plan({ items: [issue(7, ["building"])], existing: "trigger", state: emptyState() });
    expect(p.starts).toHaveLength(1);
    expect(p.skips).toEqual([]);
  });

  test("after initialization, a new match starts even with existing: ignore", () => {
    const s = state({}, true);
    const p = plan({ items: [issue(7, ["building"])], state: s, existing: "ignore" });
    expect(p.starts).toHaveLength(1);
  });

  test("a skipped record is not started later while it keeps matching", () => {
    const s = state(
      {
        "issue-building-builder/issue/7": {
          rule: "issue-building-builder",
          kind: "issue",
          number: 7,
          agent: "builder",
          sha: "",
          status: "skipped",
          at: T,
        },
      },
      true,
    );
    expect(plan({ items: [issue(7, ["building"])], state: s }).starts).toEqual([]);
  });
});

describe("planPoll: re-arming", () => {
  test("a started run is not repeated while the label stays", () => {
    const item = issue(7, ["building"]);
    const s = state({ "issue-building-builder/issue/7": started("issue-building-builder", item) });
    const p = plan({ items: [item], state: s, running: new Set(["ses_1"]) });
    expect(p.starts).toEqual([]);
    expect(p.deletes).toEqual([]);
    expect(p.running).toBe(1);
  });

  test("removing the label deletes the record and re-adding it starts again", () => {
    const item = issue(7, ["building"]);
    const s = state({ "issue-building-builder/issue/7": started("issue-building-builder", item) });
    const removed = plan({ items: [issue(7, ["bug"])], state: s });
    expect(removed.deletes).toEqual(["issue-building-builder/issue/7"]);
    expect(removed.starts).toEqual([]);
    const after = state({}, true);
    expect(plan({ items: [item], state: after }).starts).toHaveLength(1);
  });

  test("closing the item or adding a without label re-arms it", () => {
    const item = pr(2, ["needs-qa"]);
    const s = state({ [qa.id + "/pull_request/2"]: started(qa.id, item, item.sha!, "ses_q") });
    expect(plan({ items: [{ ...item, state: "closed" }], rules: [qa], state: s }).deletes).toEqual([qa.id + "/pull_request/2"]);
    expect(plan({ items: [pr(2, ["needs-qa", "needs-fix"])], rules: [qa], state: s }).deletes).toEqual([qa.id + "/pull_request/2"]);
  });

  test("failed starts are not retried until the condition changes", () => {
    const item = issue(7, ["building"]);
    const s = state({
      "issue-building-builder/issue/7": {
        rule: "issue-building-builder",
        kind: "issue",
        number: 7,
        agent: "builder",
        sha: "",
        status: "failed",
        at: T,
      },
    });
    expect(plan({ items: [item], state: s }).starts).toEqual([]);
    expect(plan({ items: [issue(7, ["other"])], state: s }).deletes).toEqual(["issue-building-builder/issue/7"]);
  });

  test("retrying hook records are candidates while matched and follow head re-arms", () => {
    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    const a = pr(5, ["needs-qa"], { sha: shaA });
    const retrying: RunRecord = {
      rule: qa.id,
      kind: "pull_request",
      number: 5,
      agent: "qa",
      sha: shaA,
      status: "retrying",
      deliveryId: "delivery-a",
      hookStatus: 500,
      hookError: "hook returned HTTP 500",
      at: T,
    };
    const s = state({ [qa.id + "/pull_request/5"]: retrying });
    const sameHead = plan({ items: [a], rules: [qa], state: s });
    expect(sameHead.starts).toHaveLength(1);
    expect(sameHead.starts[0]!.previous?.deliveryId).toBe("delivery-a");

    const moved = plan({ items: [pr(5, ["needs-qa"], { sha: shaB })], rules: [qa], state: s, maxConcurrent: 2 });
    expect(moved.starts).toHaveLength(1);
    expect(moved.starts[0]!.item.sha).toBe(shaB);

    // Removing the label clears the retrying record so a later match starts fresh.
    expect(plan({ items: [pr(5, ["bug"])], rules: [qa], state: s }).deletes).toEqual([qa.id + "/pull_request/5"]);
  });
});

describe("planPoll: pull request head commits", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);

  test("a new head commit re-arms a rule once the old session is no longer running", () => {
    const a = pr(5, ["needs-qa"], { sha: shaA });
    const s = state({ [qa.id + "/pull_request/5"]: started(qa.id, a, shaA, "ses_a") });

    const stillRunning = plan({ items: [pr(5, ["needs-qa"], { sha: shaB })], rules: [qa], state: s, running: new Set(["ses_a"]), maxConcurrent: 2 });
    expect(stillRunning.starts).toEqual([]);
    expect(stillRunning.running).toBe(1);

    const finished = plan({ items: [pr(5, ["needs-qa"], { sha: shaB })], rules: [qa], state: s, running: new Set(), maxConcurrent: 2 });
    expect(finished.starts).toHaveLength(1);
    expect(finished.starts[0]!.item.sha).toBe(shaB);
    expect(finished.starts[0]!.previous?.sessionID).toBe("ses_a");
  });

  test("a pull request adopted as skipped starts when its head commit changes", () => {
    const a = pr(6, ["needs-qa"], { sha: shaA });
    const s = state({
      [qa.id + "/pull_request/6"]: {
        rule: qa.id,
        kind: "pull_request",
        number: 6,
        agent: "qa",
        sha: shaA,
        status: "skipped",
        at: T,
      },
    });
    expect(plan({ items: [a], rules: [qa], state: s }).starts).toEqual([]);
    const moved = plan({ items: [pr(6, ["needs-qa"], { sha: shaB })], rules: [qa], state: s, maxConcurrent: 2 });
    expect(moved.starts).toHaveLength(1);
    expect(moved.starts[0]!.item.sha).toBe(shaB);
    expect(moved.starts[0]!.previous?.status).toBe("skipped");
  });

  test("same head commit does not start again", () => {
    const a = pr(5, ["needs-qa"], { sha: shaA });
    const s = state({ [qa.id + "/pull_request/5"]: started(qa.id, a, shaA, "ses_a") });
    const p = plan({ items: [a], rules: [qa], state: s, maxConcurrent: 5 });
    expect(p.starts).toEqual([]);
  });

  test("a PR record with status failed is not re-run while its sha is unchanged even with free capacity", () => {
    const a = pr(10, ["needs-qa"], { sha: shaA });
    const s = state({
      [qa.id + "/pull_request/10"]: {
        rule: qa.id,
        kind: "pull_request",
        number: 10,
        agent: "qa",
        sha: shaA,
        status: "failed",
        at: T,
      },
    });
    const p = plan({ items: [a], rules: [qa], state: s, running: new Set(), maxConcurrent: 5 });
    expect(p.starts).toEqual([]);
    expect(p.deletes).toEqual([]);
  });

  test("a failed PR record is retried when the head commit changes, once capacity is free", () => {
    const a = pr(11, ["needs-qa"], { sha: shaA });
    const b = pr(11, ["needs-qa"], { sha: shaB });
    const s = state({
      [qa.id + "/pull_request/11"]: {
        rule: qa.id,
        kind: "pull_request",
        number: 11,
        agent: "qa",
        sha: shaA,
        status: "failed",
        at: T,
      },
    });

    const busy = plan({ items: [b], rules: [qa], state: s, running: new Set(["ses_other"]), maxConcurrent: 1 });
    expect(busy.starts).toEqual([]);

    const p = plan({ items: [b], rules: [qa], state: s, running: new Set(), maxConcurrent: 2 });
    expect(p.starts).toHaveLength(1);
    expect(p.starts[0]!.item.sha).toBe(shaB);
    expect(p.starts[0]!.previous?.status).toBe("failed");
    expect(p.starts[0]!.previous?.sha).toBe(shaA);
  });

  test("existing: ignore adoption of a PR skips on the first poll and starts when the head changes later", () => {
    const first = plan({
      items: [pr(12, ["needs-qa"], { sha: shaA })],
      rules: [qa],
      existing: "ignore",
      state: emptyState(),
      maxConcurrent: 2,
    });
    expect(first.starts).toEqual([]);
    expect(first.skips).toHaveLength(1);
    const record = first.skips[0]!.record;
    expect(record).toMatchObject({ status: "skipped", kind: "pull_request", number: 12, sha: shaA });

    const adopted = state({ [first.skips[0]!.key]: record }, true);
    const same = plan({
      items: [pr(12, ["needs-qa"], { sha: shaA })],
      rules: [qa],
      existing: "ignore",
      state: adopted,
      maxConcurrent: 2,
    });
    expect(same.starts).toEqual([]);

    const moved = plan({
      items: [pr(12, ["needs-qa"], { sha: shaB })],
      rules: [qa],
      existing: "ignore",
      state: adopted,
      maxConcurrent: 2,
    });
    expect(moved.starts).toHaveLength(1);
    expect(moved.starts[0]!.item.sha).toBe(shaB);
    expect(moved.starts[0]!.previous?.status).toBe("skipped");
    expect(moved.starts[0]!.previous?.sha).toBe(shaA);
  });
});

describe("planPoll: concurrency, stop label and ordering", () => {
  test("starts only up to the free capacity and skips sessions that already finished", () => {
    const startedItem = issue(100, ["building"]);
    const items = [issue(1, ["building"]), issue(2, ["building"]), issue(3, ["building"]), startedItem];
    const s = state({ "issue-building-builder/issue/100": started("issue-building-builder", startedItem) });
    const busy = plan({ items, state: s, running: new Set(["ses_1"]), maxConcurrent: 2 });
    expect(busy.starts.map((j) => j.item.number)).toEqual([1]);
    expect(busy.running).toBe(1);
    const free = plan({ items, state: s, running: new Set(), maxConcurrent: 2 });
    expect(free.starts.map((j) => j.item.number)).toEqual([1, 2]);
  });

  test("a finished record does not count toward the limit", () => {
    const s = state({ "issue-building-builder/issue/100": started("issue-building-builder", issue(100, ["building"])) });
    const p = plan({ items: [issue(1, ["building"]), issue(2, ["building"])], state: s, running: new Set(), maxConcurrent: 2 });
    expect(p.running).toBe(0);
    expect(p.starts.map((j) => j.item.number)).toEqual([1, 2]);
  });

  test("capacity clamps to zero when running sessions meet or exceed maxConcurrent", () => {
    const items = [issue(1, ["building"]), issue(2, ["building"])];
    const atLimit = plan({ items, running: new Set(["ses_a"]), maxConcurrent: 1 });
    expect(atLimit.running).toBe(1);
    expect(atLimit.starts).toEqual([]);

    const over = plan({ items, running: new Set(["ses_a", "ses_b", "ses_c"]), maxConcurrent: 2 });
    expect(over.running).toBe(3);
    expect(over.starts).toEqual([]);
  });

  test("negative maxConcurrent never starts jobs", () => {
    const items = [issue(1, ["building"]), issue(2, ["building"])];
    for (const maxConcurrent of [0, -1, -5]) {
      const p = plan({ items, running: new Set(), maxConcurrent });
      expect(p.starts).toEqual([]);
      expect(p.running).toBe(0);
    }
  });

  test("stop label blocks new starts but records can still be cleared", () => {
    const s = state({ "issue-building-builder/issue/7": started("issue-building-builder", issue(7, ["building"])) });
    const blocked = plan({ items: [issue(1, ["building"]), issue(50, ["stop-all"]), issue(7, ["building"])], state: s });
    expect(blocked.blocked).toBe(true);
    expect(blocked.starts).toEqual([]);

    const released = plan({ items: [issue(1, ["building"]), issue(50, ["stop-all"]), issue(7, ["bug"])], state: s });
    expect(released.deletes).toEqual(["issue-building-builder/issue/7"]);
    expect(released.starts).toEqual([]);

    const off = plan({ items: [issue(1, ["building"]), issue(50, ["stop-all"])], state: s, stopLabel: false });
    expect(off.blocked).toBe(false);
    expect(off.starts).toHaveLength(1);
  });

  test("orders starts by item number, then rule order, and starts several rules on one item", () => {
    const items = [pr(9, ["needs-qa"]), pr(3, ["needs-qa"]), issue(5, ["building"]), pr(4, ["needs-qa"], { draft: true })];
    const p = plan({ items, rules: [review, qa, building], maxConcurrent: 10 });
    expect(p.starts.map((j) => `${j.rule.agent}#${j.item.number}`)).toEqual([
      "reviewer#3",
      "qa#3",
      "builder#5",
      "reviewer#9",
      "qa#9",
    ]);
  });

  test("unmatched records are deleted while others continue", () => {
    const item = issue(7, ["building"]);
    const s = state({
      "issue-building-builder/issue/7": started("issue-building-builder", item),
      "removed-rule/issue/7": started("removed-rule", item, "", "ses_x"),
      "gone/pull_request/99": started("gone", pr(99, [])),
    });
    const p = plan({ items: [item], state: s, running: new Set(["ses_1", "ses_x"]), maxConcurrent: 2 });
    expect(p.deletes.sort()).toEqual(["gone/pull_request/99", "removed-rule/issue/7"]);
    // Busy sessions count toward capacity even when their label has just been removed.
    expect(p.running).toBe(2);
  });

  test("does not mutate the input state", () => {
    const item = issue(7, ["building"]);
    const s = state({ "old/issue/1": started("old", item) });
    const snapshot = structuredClone(s);
    plan({ items: [item], state: s });
    expect(s).toEqual(snapshot);
  });
});
