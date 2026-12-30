import { hookPayload, type HookResult, type HookSender } from "./hook.ts";
import { planPoll } from "./plan.ts";
import type { Config, Item, RunRecord, StartJob, StartResult, State } from "./types.ts";
import { emptyState } from "./types.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface TimerHandle {
  unref?(): void;
}

export interface Timers {
  set(fn: () => void, ms: number): TimerHandle;
  clear(handle: TimerHandle): void;
}

const realTimers: Timers = {
  set(fn, ms) {
    return setTimeout(fn, ms) as unknown as TimerHandle;
  },
  clear(handle) {
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
  },
};

export interface EngineDeps {
  config: Config;
  github: { listOpenItems(): Promise<Item[]> };
  store: { load(): Promise<State | undefined>; save(state: State): Promise<void> };
  /** Session mode runner. Required when jobHook is not configured. */
  runner?: {
    isRunning(sessionID: string): Promise<boolean>;
    start(job: StartJob): Promise<StartResult>;
  };
  /** Job hook sender. Required when jobHook is configured. */
  hook?: HookSender;
  now(): number;
  log(level: LogLevel, message: string): void;
  /** Replaced in tests so timer behaviour is deterministic. */
  timers?: Timers;
}

const STATUSES = new Set(["started", "skipped", "failed", "queued", "retrying"]);

function validRecord(value: unknown): value is RunRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.rule === "string" &&
    (r.kind === "issue" || r.kind === "pull_request") &&
    typeof r.number === "number" &&
    Number.isInteger(r.number) &&
    typeof r.agent === "string" &&
    typeof r.sha === "string" &&
    typeof r.status === "string" &&
    STATUSES.has(r.status) &&
    typeof r.at === "number" &&
    (r.sessionID === undefined || typeof r.sessionID === "string") &&
    (r.directory === undefined || typeof r.directory === "string") &&
    (r.deliveryId === undefined || typeof r.deliveryId === "string") &&
    (r.hookStatus === undefined || typeof r.hookStatus === "number") &&
    (r.hookError === undefined || typeof r.hookError === "string")
  );
}

export function validState(state: unknown): state is State {
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  const s = state as Partial<State>;
  if (s.version !== 1 || typeof s.initialized !== "boolean") return false;
  if (!s.runs || typeof s.runs !== "object" || Array.isArray(s.runs)) return false;
  if (s.orphans !== undefined && (!Array.isArray(s.orphans) || !s.orphans.every((id) => typeof id === "string"))) {
    return false;
  }
  return Object.values(s.runs).every(validRecord);
}

/** Polling loop and the side effects of a poll. All decisions live in planPoll. */
export class Engine {
  private state: State = emptyState();
  private loading: Promise<boolean> | undefined;
  private dirty = false;
  private polling = false;
  private rerun = false;
  private stopped = false;
  private timer: TimerHandle | undefined;
  private activePoll: Promise<void> | undefined;
  private readonly timers: Timers;

  constructor(private readonly deps: EngineDeps) {
    this.timers = deps.timers ?? realTimers;
    if (deps.config.jobHook && !deps.hook) throw new Error("job hook mode requires a hook sender");
    if (!deps.config.jobHook && !deps.runner) throw new Error("session mode requires a runner");
  }

  getState(): State {
    return this.state;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    const loaded = await this.ensureLoaded();
    if (this.stopped) return;
    this.schedule();
    if (loaded) await this.poll("startup");
  }

  /** Stop accepting new polls and timer fires immediately, without waiting for the active poll. */
  beginStop(): void {
    this.stopped = true;
    if (this.timer) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  /**
   * Stop polling and wait for an in-flight poll to settle. "bounded" (used during shutdown) waits
   * at most 2 seconds so cleanup can never hang; "full" (used when a new instance replaces this
   * one) waits for the poll to finish, including any session start and its save.
   */
  async stop(wait: "bounded" | "full" = "bounded"): Promise<void> {
    this.deps.log("debug", "engine stopping");
    this.beginStop();
    const active = this.activePoll;
    if (active) {
      if (wait === "full") {
        await active;
      } else {
        let resolveBound: (() => void) | undefined;
        const bound = new Promise<void>((resolve) => {
          resolveBound = resolve;
        });
        const handle = this.timers.set(() => resolveBound?.(), 2000);
        handle.unref?.();
        try {
          await Promise.race([active, bound]);
        } finally {
          this.timers.clear(handle);
        }
      }
    }
    if (this.dirty) await this.save();
  }

  /** Resolves when no poll is currently running. Does not stop the engine. */
  whenIdle(): Promise<void> {
    return this.activePoll ?? Promise.resolve();
  }

  /** Ask for a poll now. Calls made while a poll runs collapse into one more poll after it. */
  wake(reason: string): void {
    if (this.stopped) return;
    if (this.polling) {
      this.deps.log("debug", `wake (${reason}): poll already running, queued one more`);
      this.rerun = true;
      return;
    }
    this.deps.log("debug", `wake (${reason})`);
    void this.poll(reason);
  }

  private schedule(): void {
    const { pollMs } = this.deps.config;
    if (this.stopped || pollMs === false) return;
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      void this.poll("timer").finally(() => this.schedule());
    }, pollMs);
    this.timer.unref?.();
  }

  /**
   * Load persisted state once. A corrupt document is discarded; a failed read is retried on the
   * next poll instead of being replaced, so a transient storage error can never overwrite history.
   */
  private ensureLoaded(): Promise<boolean> {
    if (!this.loading) {
      const attempt = (async (): Promise<boolean> => {
        try {
          const saved = await this.deps.store.load();
          if (validState(saved)) {
            this.state = saved;
          } else {
            if (saved !== undefined) this.deps.log("warn", "could not load saved state, starting fresh: unrecognised format");
            this.state = emptyState();
          }
          return true;
        } catch (error) {
          this.deps.log("warn", `could not load saved state, will retry: ${message(error)}`);
          return false;
        }
      })();
      this.loading = attempt.then((ok) => {
        if (!ok) this.loading = undefined;
        return ok;
      });
    }
    return this.loading;
  }

  /**
   * Run a poll. Never rejects: an unexpected error is logged so that a timer or webhook wake
   * cannot turn into an unhandled rejection that takes the server down.
   */
  async poll(reason: string): Promise<void> {
    if (this.stopped) return;
    if (this.polling) {
      this.rerun = true;
      return;
    }
    this.polling = true;
    let current = reason;
    const run = (async () => {
      do {
        this.rerun = false;
        try {
          await this.pollOnce(current);
        } catch (error) {
          this.deps.log("error", `poll (${current}) failed unexpectedly: ${message(error)}`);
        }
        current = "queued wake";
      } while (this.rerun && !this.stopped);
    })().finally(() => {
      this.polling = false;
      if (this.activePoll === run) this.activePoll = undefined;
    });
    this.activePoll = run;
    await run;
  }

  private async pollOnce(reason: string): Promise<void> {
    if (!(await this.ensureLoaded())) return;
    if (this.stopped) return;
    if (this.dirty) await this.save();

    let items: Item[];
    try {
      items = await this.deps.github.listOpenItems();
    } catch (error) {
      this.deps.log("error", `poll (${reason}) failed: ${message(error)}`);
      return;
    }
    this.deps.log("debug", `poll (${reason}): ${items.length} open item(s)`);

    let orphansChanged = false;
    const running = new Set<string>();
    if (!this.deps.config.jobHook) {
      // Sessions from current records plus sessions whose record was deleted while they kept running.
      const candidates = new Set<string>();
      for (const record of Object.values(this.state.runs)) {
        if (record.status === "started" && record.sessionID) candidates.add(record.sessionID);
      }
      for (const id of this.state.orphans ?? []) candidates.add(id);

      const idleOrphans: string[] = [];
      for (const sessionID of candidates) {
        let busy = false;
        try {
          busy = await this.deps.runner!.isRunning(sessionID);
        } catch (error) {
          this.deps.log("warn", `could not read session ${sessionID}: ${message(error)}`);
        }
        if (busy) running.add(sessionID);
        else if (this.state.orphans?.includes(sessionID)) idleOrphans.push(sessionID);
      }
      if (idleOrphans.length > 0 && this.state.orphans) {
        this.state.orphans = this.state.orphans.filter((id) => !idleOrphans.includes(id));
        if (this.state.orphans.length === 0) delete this.state.orphans;
        orphansChanged = true;
      }
    }

    const plan = planPoll({
      items,
      rules: this.deps.config.rules,
      stopLabel: this.deps.config.stopLabel,
      existing: this.deps.config.existing,
      maxConcurrent: this.deps.config.maxConcurrent,
      state: this.state,
      running,
      now: this.deps.now(),
    });

    let changed = orphansChanged;
    for (const key of plan.deletes) {
      const record = this.state.runs[key];
      if (record?.sessionID && running.has(record.sessionID)) {
        const orphans = this.state.orphans ?? [];
        if (!orphans.includes(record.sessionID)) this.state.orphans = [...orphans, record.sessionID];
      }
      delete this.state.runs[key];
      changed = true;
    }
    for (const { key, record } of plan.skips) {
      this.state.runs[key] = record;
      changed = true;
    }
    if (plan.initialized && !this.state.initialized) {
      this.state.initialized = true;
      changed = true;
    }
    // Save bookkeeping (deletes, adoptions, initialisation) before starting anything.
    if (changed) await this.save();

    this.deps.log(
      "debug",
      `poll (${reason}): plan starts=${plan.starts.length} deletes=${plan.deletes.length} skips=${plan.skips.length} blocked=${plan.blocked} running=${plan.running}`,
    );
    let started = 0;
    for (const job of plan.starts) {
      if (this.stopped) break;
      if (await this.startJob(job)) started++;
    }

    if (started > 0) {
      this.deps.log("info", `poll (${reason}): started ${started} job(s); ${plan.running} running`);
    } else if (plan.starts.length > 0 && this.stopped) {
      this.deps.log("debug", `poll (${reason}): stopped before starting ${plan.starts.length} planned job(s)`);
    }
  }

  private async startJob(job: StartJob): Promise<boolean> {
    if (this.deps.config.jobHook) return this.deliverHookJob(job);
    return this.startSessionJob(job);
  }

  private async startSessionJob(job: StartJob): Promise<boolean> {
    const { rule, item, key } = job;
    const sha = item.kind === "pull_request" ? (item.sha ?? "") : "";
    const base = {
      rule: rule.id,
      kind: item.kind,
      number: item.number,
      agent: rule.agent,
      sha,
      at: this.deps.now(),
    };
    let result: StartResult;
    try {
      result = await this.deps.runner!.start(job);
    } catch (error) {
      // Record the failure so a missing agent or bad worktree does not retry every poll.
      this.state.runs[key] = { ...base, status: "failed" };
      await this.save();
      this.deps.log("error", `could not start ${rule.agent} for ${item.kind} #${item.number}: ${message(error)}`);
      return false;
    }
    // Only the start itself is in the try above: once a session exists its record must stay "started".
    this.state.runs[key] = { ...base, status: "started", sessionID: result.sessionID, directory: result.directory };
    await this.save();
    const head = item.kind === "pull_request" && sha ? `@${sha.slice(0, 7)}` : "";
    this.deps.log("info", `started ${rule.agent} for ${item.kind} #${item.number}${head} as ${result.sessionID} in ${result.directory}`);
    return true;
  }

  private async deliverHookJob(job: StartJob): Promise<boolean> {
    const { rule, item, key } = job;
    const payload = hookPayload({ repo: this.deps.config.repo, rule, item });
    const head = item.kind === "pull_request" && payload.head_sha ? `@${payload.head_sha.slice(0, 7)}` : "";
    let result: HookResult;
    try {
      result = await this.deps.hook!.send(payload);
    } catch (error) {
      result = { outcome: "retry", detail: message(error) };
    }
    const base = {
      rule: rule.id,
      kind: item.kind,
      number: item.number,
      agent: rule.agent,
      sha: payload.head_sha,
      deliveryId: payload.delivery_id,
      at: this.deps.now(),
    };
    const meta = {
      ...(result.status !== undefined ? { hookStatus: result.status } : {}),
      ...(result.detail ? { hookError: result.detail } : {}),
    };
    if (result.outcome === "accepted") {
      this.state.runs[key] = { ...base, status: "queued", ...meta };
      await this.save();
      const status = result.status !== undefined ? `, HTTP ${result.status}` : "";
      this.deps.log(
        "info",
        `queued ${rule.agent} for ${item.kind} #${item.number}${head} via job hook (delivery ${payload.delivery_id}${status})`,
      );
      return true;
    }
    if (result.outcome === "retry") {
      this.state.runs[key] = { ...base, status: "retrying", ...meta };
      await this.save();
      this.deps.log(
        "warn",
        `job hook delivery for ${rule.agent} on ${item.kind} #${item.number}${head} will be retried: ${result.detail ?? "unknown error"}`,
      );
      return false;
    }
    this.state.runs[key] = { ...base, status: "failed", ...meta };
    await this.save();
    this.deps.log(
      "error",
      `job hook rejected ${rule.agent} for ${item.kind} #${item.number}${head}; not retrying until the label changes: ${result.detail ?? "unknown error"}`,
    );
    return false;
  }

  private async save(): Promise<void> {
    try {
      await this.deps.store.save(this.state);
      this.dirty = false;
    } catch (error) {
      this.dirty = true;
      this.deps.log("error", `could not save state: ${message(error)}`);
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
