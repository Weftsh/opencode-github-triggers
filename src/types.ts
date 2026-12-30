export type Kind = "issue" | "pull_request";

/** An open GitHub issue or pull request, normalised from the REST API. */
export interface Item {
  kind: Kind;
  number: number;
  title: string;
  url: string;
  labels: string[];
  state: "open" | "closed";
  author?: string;
  /** Pull requests only. */
  draft?: boolean;
  /** Pull request head commit. Absent for issues. */
  sha?: string;
  /** Pull request head branch. */
  headRef?: string;
  /** True when a pull request's head lives in another repository. */
  fork?: boolean;
}

export interface Rule {
  id: string;
  on: Kind;
  label: string;
  without: string[];
  agent: string;
  prompt?: string;
  worktree: boolean;
  includeDrafts: boolean;
  includeForks: boolean;
}

export interface WebhookConfig {
  port: number;
  host: string;
  path: string;
  secretEnv: string;
}

export interface JobHookConfig {
  url: string;
  tokenEnv: string;
  timeoutMs: number;
}

export interface Config {
  repo: string;
  rules: Rule[];
  /** Milliseconds between polls, or false when polling is off. */
  pollMs: number | false;
  maxConcurrent: number;
  stopLabel: string | false;
  existing: "ignore" | "trigger";
  webhook: WebhookConfig | false;
  jobHook: JobHookConfig | false;
  tokenEnv: string;
  apiBase: string;
}

export interface RunRecord {
  rule: string;
  kind: Kind;
  number: number;
  agent: string;
  /** Head commit for pull requests, empty string for issues. */
  sha: string;
  status: "started" | "skipped" | "failed" | "queued" | "retrying";
  sessionID?: string;
  directory?: string;
  /** Job hook mode: deterministic idempotency key of the last delivery attempt. */
  deliveryId?: string;
  /** Job hook mode: HTTP status of the last delivery attempt, absent for network/timeout failures. */
  hookStatus?: number;
  /** Job hook mode: short failure reason of the last delivery attempt. */
  hookError?: string;
  at: number;
}

export interface State {
  version: 1;
  initialized: boolean;
  runs: Record<string, RunRecord>;
  /**
   * Session ids that were still executing when their run record was deleted (label removed,
   * item closed, or rule changed). They keep counting toward maxConcurrent until they finish.
   */
  orphans?: string[];
}

export interface StartJob {
  key: string;
  rule: Rule;
  item: Item;
  previous?: RunRecord;
}

export interface StartResult {
  sessionID: string;
  directory: string;
}

export interface PlanInput {
  items: Item[];
  rules: Rule[];
  stopLabel: string | false;
  existing: "ignore" | "trigger";
  maxConcurrent: number;
  state: State;
  /** Session IDs that are executing right now. */
  running: ReadonlySet<string>;
  now: number;
}

export interface Plan {
  deletes: string[];
  skips: Array<{ key: string; record: RunRecord }>;
  starts: StartJob[];
  initialized: boolean;
  blocked: boolean;
  running: number;
}

export function emptyState(): State {
  return { version: 1, initialized: false, runs: {} };
}
