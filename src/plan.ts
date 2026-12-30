import { hasStopLabel, ruleMatches, runKey } from "./match.ts";
import type { Plan, PlanInput, Rule, RunRecord, StartJob } from "./types.ts";

/**
 * Decide what one poll should do. Pure: no I/O, no clock, no randomness.
 *
 * Rules are level-triggered. A rule/item pair runs once while it matches; removing the label (or
 * closing the item, or adding a "without" label) deletes the record and re-arms it. For a pull
 * request, a new head commit re-arms the rule once the previous session is no longer running.
 */
export function planPoll(input: PlanInput): Plan {
  const { items, rules, state, running, now } = input;

  const matched = new Map<string, { rule: Rule; item: PlanInput["items"][number]; order: number }>();
  let order = 0;
  for (const rule of rules) {
    for (const item of items) {
      if (ruleMatches(rule, item)) matched.set(runKey(rule.id, item), { rule, item, order: order++ });
    }
  }

  const deletes: string[] = [];
  const surviving = new Map<string, RunRecord>();
  for (const [key, record] of Object.entries(state.runs)) {
    if (matched.has(key)) surviving.set(key, record);
    else deletes.push(key);
  }

  const skips: Plan["skips"] = [];
  const candidates: Array<StartJob & { order: number }> = [];

  for (const [key, { rule, item, order }] of matched) {
    const record = surviving.get(key);
    const sha = item.kind === "pull_request" ? (item.sha ?? "") : "";

    if (!record) {
      if (!state.initialized && input.existing === "ignore") {
        skips.push({
          key,
          record: {
            rule: rule.id,
            kind: item.kind,
            number: item.number,
            agent: rule.agent,
            sha,
            status: "skipped",
            at: now,
          },
        });
      } else {
        candidates.push({ key, rule, item, order });
      }
      continue;
    }

    // A job hook delivery failed retryably. Retry while the rule still matches; the delivery id is
    // derived from the current head, so a pull request that moved on gets a fresh delivery instead.
    if (record.status === "retrying") {
      if (record.sessionID && running.has(record.sessionID)) continue;
      candidates.push({ key, rule, item, previous: record, order });
      continue;
    }

    // Pull request moved to a new head commit while the rule still matches. This also wakes a
    // record adopted as "skipped" or whose start failed: new commits are new activity.
    if (item.kind === "pull_request" && sha !== record.sha) {
      if (record.sessionID && running.has(record.sessionID)) continue; // let the old run finish first
      candidates.push({ key, rule, item, previous: record, order });
    }
  }

  candidates.sort((a, b) => a.item.number - b.item.number || a.order - b.order);

  // Every busy session counts, including ones whose label was just removed: the work is still happening.
  const runningCount = running.size;

  const blocked = hasStopLabel(items, input.stopLabel);
  const capacity = blocked ? 0 : Math.max(0, input.maxConcurrent - runningCount);
  const starts: StartJob[] = candidates.slice(0, capacity).map(({ order: _order, ...job }) => job);

  return {
    deletes,
    skips,
    starts,
    initialized: true,
    blocked,
    running: runningCount,
  };
}
