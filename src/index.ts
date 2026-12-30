import { execFileSync } from "node:child_process";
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

function resolveToken(config: Config): string | undefined {
  const fromEnv = process.env[config.tokenEnv]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromGh = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (fromGh) return fromGh;
  } catch {
    // gh is not installed or not signed in; the env var is the documented path.
  }
  return undefined;
}

/** Read a timestamp that may arrive as epoch milliseconds, an ISO string, a Date or a DateTime. */
export function toMillis(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === "object") {
    const epoch = (value as { epochMillis?: unknown }).epochMillis;
    if (typeof epoch === "number" && Number.isFinite(epoch)) return epoch;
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

function shorten(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export function worktreeName(rule: Rule, item: Pick<Item, "kind" | "number">): string {
  const raw = `gh-${item.kind === "pull_request" ? "pr" : "issue"}-${item.number}-${rule.agent}`;
  const clean = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return clean.slice(0, 60);
}

async function directoryFor(ctx: Ctx, projectID: string, repoDir: string, rule: Rule, item: Item): Promise<string> {
  if (!rule.worktree) return repoDir;
  const name = worktreeName(rule, item);
  const entries = await ctx.worktree.list({ projectID });
  const existing = entries.find((entry) => basename(entry.directory) === name && existsSync(entry.directory));
  if (existing) return existing.directory;
  const created = await ctx.worktree.create({ projectID, name });
  return created.directory;
}

function makeRunner(ctx: Ctx, config: Config, repoDir: string) {
  const projectID = ctx.location.project.id;
  return {
    async isRunning(sessionID: string): Promise<boolean> {
      try {
        const session = await ctx.session.get({ sessionID });
        return isSessionRunning(session as { time?: { busy?: unknown; idle?: unknown } });
      } catch {
        return false;
      }
    },

    async start(job: StartJob): Promise<StartResult> {
      const { rule, item } = job;
      const agents = await ctx.agent.list();
      if (!agents.data.some((agent) => agent.id === rule.agent)) {
        throw new Error(`agent "${rule.agent}" is not configured for this project`);
      }
      const directory = await directoryFor(ctx, projectID, repoDir, rule, item);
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
      try {
        await ctx.session.prompt({ sessionID: session.id, text });
      } catch (error) {
        return { sessionID: session.id, directory, promptError: message(error) };
      }
      return { sessionID: session.id, directory };
    },
  };
}

function makeStore(ctx: Ctx) {
  return {
    async load(): Promise<State | undefined> {
      const raw = await ctx.storage.get("state");
      return raw as unknown as State | undefined;
    },
    async save(state: State): Promise<void> {
      await ctx.storage.set("state", state as unknown as Parameters<Ctx["storage"]["set"]>[1]);
    },
  };
}

export default Plugin.define({
  id: "opencode-github-triggers",

  async setup(ctx) {
    if (!isCanonicalLocation(ctx)) return;

    let config: Config;
    try {
      config = normalizeConfig(ctx.options);
    } catch (error) {
      log("error", `invalid configuration: ${message(error)}`);
      return;
    }

    const token = resolveToken(config);
    if (!token) {
      log("error", `no GitHub token found; set ${config.tokenEnv} in the server environment`);
      return;
    }

    const repoDir = ctx.location.directory;
    const engine = new Engine({
      config,
      github: new GitHubClient(config.repo, token, config.apiBase),
      store: makeStore(ctx),
      runner: makeRunner(ctx, config, repoDir),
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

    log(
      "info",
      `watching ${config.repo}: ${config.rules.length} rule(s), poll ${config.pollMs === false ? "off" : `${Math.round(config.pollMs / 1000)}s`}, max ${config.maxConcurrent} concurrent, existing ${config.existing}`,
    );

    // Never await the first poll here. Prompting a session in the canonical checkout waits for
    // this plugin's setup to resolve, so awaiting a poll that starts such a session would
    // deadlock the server. Poll in the background; setup returns its cleanup straight away.
    void engine.start().catch((error) => log("error", `engine stopped unexpectedly: ${message(error)}`));

    return async () => {
      await engine.stop();
      if (server) await closeServer(server);
    };
  },
});
