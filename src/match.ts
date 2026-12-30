import type { Item, Rule } from "./types.ts";

/** GitHub label names are case-insensitive. */
export function hasLabel(labels: string[], wanted: string): boolean {
  const target = wanted.toLowerCase();
  return labels.some((label) => label.toLowerCase() === target);
}

/** Whether an item currently satisfies a rule's label conditions. */
export function ruleMatches(rule: Rule, item: Item): boolean {
  if (item.state !== "open") return false;
  if (rule.on !== item.kind) return false;
  if (!hasLabel(item.labels, rule.label)) return false;
  for (const label of rule.without) {
    if (hasLabel(item.labels, label)) return false;
  }
  if (item.kind === "pull_request") {
    if (item.draft && !rule.includeDrafts) return false;
    if (item.fork && !rule.includeForks) return false;
  }
  return true;
}

/** One record per rule and item. Pull request head changes are handled in the planner. */
export function runKey(ruleId: string, item: Pick<Item, "kind" | "number">): string {
  return `${ruleId}/${item.kind}/${item.number}`;
}

export function hasStopLabel(items: Item[], stopLabel: string | false): boolean {
  if (!stopLabel) return false;
  return items.some((item) => item.state === "open" && hasLabel(item.labels, stopLabel));
}
