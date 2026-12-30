import { planPoll } from "./plan.ts";
import type { Config, Item, Rule, StartJob, StartResult, State } from "./types.ts";
import { emptyState } from "./types.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface EngineDeps {
  config: Config;
  github: { listOpenItems(): Promise<Item[]> };
  store: { load(): Promise<State | undefined>; save(state: State): Promise<void> };
  runner: {
    isRunning(sessionID: string): Promise<boolean>;
    start(job: StartJob): Promise<StartResult>;
  };
  now(): number;
  log(level: LogLevel, message: string): void;
}

function validState(state: unknown): state is State {
  if (!state || typeof state !== "object") return false;
  const s = state as Partial<State>;
  return s.version === 1 && typeof s.initialized === "boolean" && typeof s.runs === "object" && s.runs !== null;
}

/** Polling loop and the side effects of a poll. All decisions live in planPoll. */
export class Engine {
  private state: State = emptyState();
  private loading: Promise<void> | undefined;
  private polling = false;
  private rerun = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: EngineDeps) {}

  getState(): State {
    return this.state;
  }

  async start(): Promise<void> {
    await this.ensureLoaded();
    this.schedule();
    await this.poll("startup");
  }

  async stop(): Promise<void> {
    this.deps.log("debug", "engine stopping");
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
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
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll("timer").finally(() => this.schedule());
    }, pollMs);
    this.timer.unref?.();
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loading) {
      this.loading = (async () => {
        try {
          const saved = await this.deps.store.load();
          if (validState(saved)) {
            this.state = saved;
          } else {
            if (saved !== undefined) this.deps.log("warn", "could not load saved state, starting fresh: unrecognised format");
            this.state = emptyState();
          }
        } catch (error) {
          this.deps.log("warn", `could not load saved state, starting fresh: ${message(error)}`);
          this.state = emptyState();
        }
      })();
    }
    return this.loading;
  }

  async poll(reason: string): Promise<void> {
    if (this.stopped) return;
    if (this.polling) {
      this.rerun = true;
      return;
    }
    this.polling = true;
    try {
      let current = reason;
      do {
        this.rerun = false;
        await this.pollOnce(current);
        current = "queued wake";
      } while (this.rerun && !this.stopped);
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(reason: string): Promise<void> {
    await this.ensureLoaded();
    if (this.stopped) return;

    let items: Item[];
    try {
      items = await this.deps.github.listOpenItems();
    } catch (error) {
      this.deps.log("error", `poll (${reason}) failed: ${message(error)}`);
      return;
    }
    this.deps.log("debug", `poll (${reason}): ${items.length} open item(s)`);

    const running = new Set<string>();
    for (const record of Object.values(this.state.runs)) {
      if (record.status !== "started" || !record.sessionID || running.has(record.sessionID)) continue;
      try {
        if (await this.deps.runner.isRunning(record.sessionID)) running.add(record.sessionID);
      } catch (error) {
        this.deps.log("warn", `could not read session ${record.sessionID}: ${message(error)}`);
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

    let changed = false;
    for (const key of plan.deletes) {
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
    for (const job of plan.starts) {
      if (this.stopped) break;
      await this.startJob(job);
    }

    if (plan.starts.length > 0) {
      this.deps.log(
        "info",
        `poll (${reason}): started ${plan.starts.length} job(s); ${plan.running} running`,
      );
    }
  }

  private async startJob(job: StartJob): Promise<void> {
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
    try {
      const result = await this.deps.runner.start(job);
      this.state.runs[key] = { ...base, status: "started", sessionID: result.sessionID, directory: result.directory };
      await this.save();
      const head = item.kind === "pull_request" && sha ? `@${sha.slice(0, 7)}` : "";
      if (result.promptError) {
        this.deps.log(
          "warn",
          `started ${rule.agent} for ${item.kind} #${item.number}${head} as ${result.sessionID}, but sending the prompt failed: ${result.promptError}`,
        );
      } else {
        this.deps.log("info", `started ${rule.agent} for ${item.kind} #${item.number}${head} as ${result.sessionID} in ${result.directory}`);
      }
    } catch (error) {
      // Record the failure so a missing agent or bad worktree does not retry every poll.
      this.state.runs[key] = { ...base, status: "failed" };
      await this.save();
      this.deps.log("error", `could not start ${rule.agent} for ${item.kind} #${item.number}: ${message(error)}`);
    }
  }

  private async save(): Promise<void> {
    try {
      await this.deps.store.save(this.state);
    } catch (error) {
      this.deps.log("error", `could not save state: ${message(error)}`);
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
