import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { Plugin } from "@opencode/plugin";
import { normalizeConfig } from "./config.ts";
import { Engine, type LogLevel } from "./engine.ts";
import { GitHubClient } from "./github.ts";
import { DEFAULT_PROMPT, promptVars, renderPrompt } from "./prompt.ts";
import type { Config, Item, Rule, StartJob, StartResult, State } from "./types.ts";
import { closeServer, startWebhookServer } from "./webhook.ts";

type Ctx = Plugin.Context;

const PREFIX = "[github-triggers]";

export type Cleanup = (options?: { full?: boolean }) => Promise<void>;

/** Cleanup functions of the instances active in this process, keyed by real directory. */
const active = new Map<string, Cleanup>();
/** Setup chains per real directory, so overlapping setups run one after the other. */
const setupChains = new Map<string, Promise<void>>();
/** Polls of a previous instance that were still running when its cleanup returned. */
const settling = new Map<string, Promise<void>>();

const LEGACY_STATE_KEY = "state";

/** Sessions whose execution is running in this server process, keyed by canonical directory. */
const liveExecutions = new Map<string, Set<string>>();

const EXECUTION_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

/** Update a live-execution set from one OpenCode session event. */
export function applyExecutionEvent(live: Set<string>, event: unknown): void {
  if (!event || typeof event !== "object") return;
  const e = event as { type?: unknown; data?: { sessionID?: unknown } | null };
  const id = e.data?.sessionID;
  if (typeof id !== "string" || id === "") return;
  if (e.type === "session.execution.started") live.add(id);
  else if (
    e.type === "session.execution.succeeded" ||
    e.type === "session.execution.failed" ||
    e.type === "session.execution.interrupted"
  ) {
    live.delete(id);
  }
}

/** Record an execution event for a canonical directory (used by tests before setup). */
export function noteExecutionEvent(canonical: string, event: unknown): void {
  let live = liveExecutions.get(canonical);
  if (!live) {
    live = new Set<string>();
    liveExecutions.set(canonical, live);
  }
  applyExecutionEvent(live, event);
}

function log(level: LogLevel, message: string): void {
  if (level === "debug" && !process.env.GITHUB_TRIGGERS_DEBUG) return;
  const line = `${PREFIX}${level === "debug" ? " [debug]" : ""} ${message}`;
  if (level === "info" || level === "debug") console.log(line);
  else console.error(line);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * OpenCode loads a plugin once per location, including every worktree. Only the instance whose
 * directory is the project's canonical checkout may poll or listen.
 */
export function isCanonicalLocation(ctx: Pick<Ctx, "location">): boolean {
  return real(ctx.location.directory) === real(ctx.location.project.canonical);
}

/**
 * Storage is shared by every instance of a plugin id on the server, so state keys name the
 * project and repository they belong to.
 */
export function stateKey(projectID: string, repo: string): string {
  return `state:${projectID}:${repo.toLowerCase()}`;
}

export function worktreeKey(projectID: string, repo: string): string {
  return `worktrees:${projectID}:${repo.toLowerCase()}`;
}

export interface StoreIo {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

/**
 * State store for one project and repository. Earlier versions wrote a single "state" key for the
 * whole server; when the scoped key is empty, that document is claimed, copied to the scoped key
 * and removed from the legacy key.
 */
export function createStore(
  storage: StoreIo,
  key: string,
  legacyKey: string,
  log: (level: LogLevel, message: string) => void = () => {},
) {
  return {
    async load(): Promise<State | undefined> {
      const current = await storage.get(key);
      if (current !== undefined) return current as State | undefined;
      const legacy = await storage.get(legacyKey);
      if (legacy === undefined) return undefined;
      await storage.set(key, legacy);
      try {
        await storage.remove(legacyKey);
      } catch (error) {
        log("warn", `could not remove legacy state key "${legacyKey}": ${message(error)}`);
      }
      return legacy as State | undefined;
    },
    async save(state: State): Promise<void> {
      await storage.set(key, state as unknown as Parameters<StoreIo["set"]>[1]);
    },
  };
}

export function resolveToken(config: Config): Promise<string | undefined> {
  const fromEnv = process.env[config.tokenEnv]?.trim();
  if (fromEnv) return Promise.resolve(fromEnv);
  return new Promise((resolve) => {
    execFile(
      "gh",
      ["auth", "token"],
      { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" },
      (error, stdout) => {
        const fromGh = !error && typeof stdout === "string" ? stdout.trim() : "";
        resolve(fromGh || undefined);
      },
    );
  });
}

/** Read a timestamp that may arrive as epoch milliseconds, an ISO string, a Date or a DateTime. */
export function toMillis(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (value && typeof value === "object") {
    const candidate = value as { epochMillis?: unknown; epochMilliseconds?: unknown };
    if (typeof candidate.epochMillis === "number" && Number.isFinite(candidate.epochMillis)) {
      return candidate.epochMillis;
    }
    if (typeof candidate.epochMilliseconds === "number" && Number.isFinite(candidate.epochMilliseconds)) {
      return candidate.epochMilliseconds;
    }
  }
  return undefined;
}

/**
 * A session is executing while its latest execution start (`busy`) is newer than the last completed
 * execution end (`idle`). A session that never ran, or whose latest run finished, is idle.
 */
export function isSessionRunning(session: { time?: { busy?: unknown; idle?: unknown } } | undefined): boolean {
  const busy = toMillis(session?.time?.busy);
  if (busy === undefined) return false;
  const idle = toMillis(session?.time?.idle);
  return idle === undefined || busy > idle;
}

export function isMissingSessionError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const e = error as { status?: unknown; _tag?: unknown; name?: unknown };
    if (e.status === 404) return true;
    for (const candidate of [e._tag, e.name]) {
      if (typeof candidate === "string" && /notfound/i.test(candidate)) return true;
    }
  }
  return /not\s*found|notfound|sessionnotfound/i.test(message(error));
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `session.prompt` returns once the prompt has been accepted, and the execution's `busy` mark is
 * written a moment later. Wait briefly for that mark so an immediate poll cannot mistake the new
 * session for an idle one and start more work than allowed.
 */
export async function waitForExecutionStart(
  get: () => Promise<{ time?: { busy?: unknown } }>,
  timeoutMs = 1000,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  stepMs = 25,
): Promise<void> {
  const attempts = Math.max(1, Math.ceil(timeoutMs / stepMs));
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const session = await get();
      if (session?.time?.busy !== undefined) return;
    } catch {
      return;
    }
    if (attempt < attempts - 1) await sleep(stepMs);
  }
}

function shorten(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export function worktreeName(rule: Rule, item: Pick<Item, "kind" | "number">): string {
  const raw = `gh-${item.kind === "pull_request" ? "pr" : "issue"}-${item.number}-${rule.agent}`;
  const clean = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return clean.slice(0, 60);
}

async function readWorktreeMap(ctx: Ctx, key: string): Promise<Record<string, string>> {
  try {
    const raw = await ctx.storage.get(key);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const map: Record<string, string> = {};
      for (const [name, directory] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof directory === "string") map[name] = directory;
      }
      return map;
    }
  } catch (error) {
    log("warn", `could not read saved worktree directories: ${message(error)}`);
  }
  return {};
}

async function directoryFor(
  ctx: Ctx,
  projectID: string,
  repoDir: string,
  rule: Rule,
  item: Item,
  key: string,
): Promise<string> {
  if (!rule.worktree) return repoDir;
  const name = worktreeName(rule, item);
  const map = await readWorktreeMap(ctx, key);
  const saved = map[name];
  if (saved && existsSync(saved)) return saved;

  const remember = async (directory: string): Promise<void> => {
    map[name] = directory;
    try {
      await ctx.storage.set(key, map);
    } catch (error) {
      log("warn", `could not save worktree directory for ${name}: ${message(error)}`);
    }
  };

  try {
    const entries = await ctx.worktree.list({ projectID });
    const existing = entries.find((entry) => basename(entry.directory) === name && existsSync(entry.directory));
    if (existing) {
      await remember(existing.directory);
      return existing.directory;
    }
  } catch (error) {
    log("warn", `could not list worktrees: ${message(error)}`);
  }

  const created = await ctx.worktree.create({ projectID, name });
  await remember(created.directory);
  return created.directory;
}

function makeRunner(ctx: Ctx, config: Config, repoDir: string, projectID: string, live: Set<string>) {
  const worktrees = worktreeKey(projectID, config.repo);
  return {
    async isRunning(sessionID: string): Promise<boolean> {
      // Liveness comes from the execution event stream, not session.time: a session killed
      // mid-execution by a server restart keeps time.busy (and no idle) forever.
      if (live.has(sessionID)) return true;
      try {
        await ctx.session.get({ sessionID });
        return false;
      } catch (error) {
        if (isMissingSessionError(error)) return false;
        // Fail closed: an unreadable session might still be working.
        log("warn", `could not read session ${sessionID}: ${message(error)}; treating it as running`);
        return true;
      }
    },

    async start(job: StartJob): Promise<StartResult> {
      const { rule, item } = job;
      const agents = await ctx.agent.list();
      if (!agents.data.some((agent) => agent.id === rule.agent)) {
        throw new Error(`agent "${rule.agent}" is not configured for this project`);
      }
      const directory = await directoryFor(ctx, projectID, repoDir, rule, item, worktrees);
      const text = renderPrompt(rule.prompt ?? DEFAULT_PROMPT, promptVars({ repo: config.repo, rule, item, directory }));
      const title = `[gh ${item.kind === "issue" ? "issue" : "PR"} #${item.number}] ${rule.agent}: ${shorten(item.title, 80)}`;
      const session = await ctx.session.create({
        title,
        agent: rule.agent,
        location: { directory },
        metadata: {
          source: "opencode-github-triggers",
          repo: config.repo,
          rule: rule.id,
          kind: item.kind,
          number: item.number,
          sha: item.sha ?? "",
        },
      });
      // Count it as running from the moment the prompt is sent; a terminal execution event
      // (or a prompt failure) clears it again.
      live.add(session.id);
      try {
        await ctx.session.prompt({ sessionID: session.id, text });
        await waitForExecutionStart(() => ctx.session.get({ sessionID: session.id }));
      } catch (error) {
        live.delete(session.id);
        try {
          await ctx.session.remove({ sessionID: session.id });
        } catch {
          // The session may already be gone; the start still failed.
        }
        throw new Error(`sending the prompt failed: ${message(error)}`);
      }
      return { sessionID: session.id, directory };
    },
  };
}

function makeStore(ctx: Ctx, key: string) {
  return createStore(ctx.storage as unknown as StoreIo, key, LEGACY_STATE_KEY, log);
}

async function setupInstance(ctx: Ctx, canonical: string): Promise<Cleanup | undefined> {
  let config: Config;
  try {
    config = normalizeConfig(ctx.options);
  } catch (error) {
    log("error", `invalid configuration: ${message(error)}`);
    return;
  }

  const token = await resolveToken(config);
  if (!token) {
    log("error", `no GitHub token found; set ${config.tokenEnv} in the server environment`);
    return;
  }

  const projectID = ctx.location.project.id;
  const repoDir = ctx.location.directory;

  // Remember the live set across a replacement; validate before stopping the old instance so a
  // bad reload leaves the running instance in place.
  const inheritedLive = liveExecutions.get(canonical);
  // OpenCode may have called the old instance's cleanup with no arguments (bounded wait) before
  // calling this setup. Wait for any poll that outlived that cleanup before loading state.
  const pending = settling.get(canonical);
  if (pending) {
    await pending;
    if (settling.get(canonical) === pending) settling.delete(canonical);
  }
  const previous = active.get(canonical);
  if (previous) {
    log("info", `replacing the previous plugin instance for ${canonical}`);
    // Wait for the old instance's in-flight poll to finish so it cannot start a duplicate
    // session or save stale state after the new instance has loaded.
    await previous({ full: true });
    const lingering = settling.get(canonical);
    if (lingering) {
      await lingering;
      if (settling.get(canonical) === lingering) settling.delete(canonical);
    }
  }
  const live = inheritedLive ?? new Set<string>();
  liveExecutions.set(canonical, live);

  // The event stream is server-wide. Liveness has to come from it: a session interrupted by a
  // server stop keeps time.busy with no time.idle forever, so session times alone would keep it
  // "running" after restart.
  const eventController = new AbortController();
  try {
    const stream = ctx.event.subscribe({ types: [...EXECUTION_EVENTS], signal: eventController.signal });
    void (async () => {
      try {
        for await (const event of stream) {
          if (eventController.signal.aborted) break;
          applyExecutionEvent(live, event);
        }
      } catch (error) {
        if (!eventController.signal.aborted) log("warn", `event subscription failed: ${message(error)}`);
      }
    })();
  } catch (error) {
    log("warn", `could not subscribe to session events: ${message(error)}`);
  }

  // Drop inherited entries that ended while no subscription was attached.
  for (const sessionID of [...live]) {
    try {
      const session = await ctx.session.get({ sessionID });
      if (!isSessionRunning(session as { time?: { busy?: unknown; idle?: unknown } })) live.delete(sessionID);
    } catch (error) {
      if (isMissingSessionError(error)) live.delete(sessionID);
    }
  }

  const engine = new Engine({
    config,
    github: new GitHubClient(config.repo, token, config.apiBase),
    store: makeStore(ctx, stateKey(projectID, config.repo)),
    runner: makeRunner(ctx, config, repoDir, projectID, live),
    now: () => Date.now(),
    log,
  });

  let server: Awaited<ReturnType<typeof startWebhookServer>> | undefined;
  if (config.webhook) {
    const secret = process.env[config.webhook.secretEnv];
    if (!secret) {
      log("error", `webhook is configured but ${config.webhook.secretEnv} is empty; webhook disabled, polling still works`);
    } else {
      try {
        server = await startWebhookServer(
          config.webhook,
          secret,
          config.repo,
          (reason) => engine.wake(reason),
          (m) => log("warn", m),
        );
        log("info", `webhook listening on http://${config.webhook.host}:${config.webhook.port}${config.webhook.path}`);
      } catch (error) {
        log("error", `could not listen for webhooks on ${config.webhook.host}:${config.webhook.port}: ${message(error)}`);
      }
    }
  }

  const cleanup: Cleanup = async (options) => {
    const wait = options?.full ? "full" : "bounded";
    await engine.stop(wait);
    // Keep the completion of any still-running poll visible to the next setup; the live set is
    // kept too (reconciled there) so running sessions survive a reload.
    const idle = engine.whenIdle();
    settling.set(canonical, idle);
    eventController.abort();
    if (server) await closeServer(server);
    if (active.get(canonical) === cleanup) active.delete(canonical);
    if (wait === "full") {
      await idle;
      if (settling.get(canonical) === idle) settling.delete(canonical);
    }
  };
  active.set(canonical, cleanup);

  log(
    "info",
    `watching ${config.repo}: ${config.rules.length} rule(s), poll ${config.pollMs === false ? "off" : `${Math.round(config.pollMs / 1000)}s`}, max ${config.maxConcurrent} concurrent, existing ${config.existing}`,
  );

  // Never await the first poll here. Prompting a session in the canonical checkout waits for
  // this plugin's setup to resolve, so awaiting a poll that starts such a session would
  // deadlock the server. Poll in the background; setup returns its cleanup straight away.
  void engine.start().catch((error) => log("error", `engine stopped unexpectedly: ${message(error)}`));

  return cleanup;
}

export default Plugin.define({
  id: "opencode-github-triggers",

  async setup(ctx) {
    if (!isCanonicalLocation(ctx)) return;
    const canonical = real(ctx.location.directory);

    // Overlapping setups for the same directory run strictly one after the other. The chain is
    // registered before the first await so a second setup waits for this one to register or fail.
    const previousSetup = setupChains.get(canonical) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previousSetup.then(() => gate);
    setupChains.set(canonical, chain);
    await previousSetup;

    try {
      return await setupInstance(ctx, canonical);
    } finally {
      release();
      if (setupChains.get(canonical) === chain) setupChains.delete(canonical);
    }
  },
});
