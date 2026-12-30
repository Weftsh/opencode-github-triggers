import type { Config, JobHookConfig, Kind, Rule, WebhookConfig } from "./types.ts";

export class ConfigError extends Error {}

const TOP_KEYS = new Set([
  "repo",
  "rules",
  "poll",
  "maxConcurrent",
  "stopLabel",
  "existing",
  "worktree",
  "webhook",
  "jobHook",
  "tokenEnv",
  "apiBase",
]);

const RULE_KEYS = new Set([
  "id",
  "on",
  "label",
  "without",
  "agent",
  "prompt",
  "worktree",
  "includeDrafts",
  "includeForks",
]);

const WEBHOOK_KEYS = new Set(["port", "host", "path", "secretEnv"]);

const JOB_HOOK_KEYS = new Set(["url", "tokenEnv", "timeoutMs"]);

const JOB_HOOK_MIN_TIMEOUT_MS = 100;
const JOB_HOOK_MAX_TIMEOUT_MS = 120_000;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function fail(message: string): never {
  throw new ConfigError(message);
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function checkKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`${where}: unknown option "${key}"`);
  }
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${where} must be a non-empty string`);
  return value.trim();
}

function bool(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(`${where} must be true or false`);
  return value;
}

export function slug(value: string): string {
  const out = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return out || "x";
}

/** A number is seconds; a string takes an optional unit and defaults to seconds. */
export function parseDurationMs(value: unknown): number | false | undefined {
  if (value === false) return false;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return value === 0 ? false : Math.round(value * 1000);
  }
  if (typeof value === "string") {
    const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(value.trim());
    if (!m) return undefined;
    const n = Number(m[1]);
    const unit = (m[2] ?? "s").toLowerCase();
    const factor = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
    return n === 0 ? false : Math.round(n * factor);
  }
  return undefined;
}

function normalizeRule(raw: unknown, index: number, defaultWorktree: boolean, usedIds: Set<string>): Rule {
  const where = `rules[${index}]`;
  const obj = record(raw, where);
  checkKeys(obj, RULE_KEYS, where);

  const on = obj.on;
  if (on !== "issue" && on !== "pull_request") fail(`${where}.on must be "issue" or "pull_request"`);

  const label = text(obj.label, `${where}.label`);
  const agent = text(obj.agent, `${where}.agent`);

  let without: string[] = [];
  if (obj.without !== undefined) {
    if (!Array.isArray(obj.without)) fail(`${where}.without must be an array of labels`);
    const seen = new Set<string>();
    for (const [i, value] of obj.without.entries()) {
      const name = text(value, `${where}.without[${i}]`);
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      without.push(name);
    }
  }
  if (without.some((name) => name.toLowerCase() === label.toLowerCase())) {
    fail(`${where}: "without" must not contain the rule's own label "${label}"`);
  }

  let prompt: string | undefined;
  if (obj.prompt !== undefined) {
    if (typeof obj.prompt !== "string" || obj.prompt.trim() === "") fail(`${where}.prompt must be a non-empty string`);
    prompt = obj.prompt;
  }

  let id: string;
  if (obj.id !== undefined) {
    id = text(obj.id, `${where}.id`);
    if (!ID_RE.test(id)) fail(`${where}.id may only use letters, digits, ".", "_" and "-"`);
    if (usedIds.has(id)) fail(`${where}.id "${id}" is used by another rule`);
  } else {
    const kind = on === "issue" ? "issue" : "pr";
    const base = `${kind}-${slug(label)}-${slug(agent)}${without.length ? `-without-${slug(without.join("-"))}` : ""}`;
    id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
  }
  usedIds.add(id);

  return {
    id,
    on,
    label,
    without,
    agent,
    prompt,
    worktree: bool(obj.worktree, `${where}.worktree`, defaultWorktree),
    includeDrafts: bool(obj.includeDrafts, `${where}.includeDrafts`, false),
    includeForks: bool(obj.includeForks, `${where}.includeForks`, false),
  };
}

function normalizeWebhook(raw: unknown): WebhookConfig | false {
  if (raw === undefined || raw === false) return false;
  const obj = record(raw, "webhook");
  checkKeys(obj, WEBHOOK_KEYS, "webhook");
  const port = obj.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    fail("webhook.port must be a port number");
  }
  const host = obj.host === undefined ? "127.0.0.1" : text(obj.host, "webhook.host");
  let path = obj.path === undefined ? "/github" : text(obj.path, "webhook.path");
  if (!path.startsWith("/")) fail('webhook.path must start with "/"');
  if (path.length > 1 && path.endsWith("/")) path = path.replace(/\/+$/, "");
  const secretEnv = obj.secretEnv === undefined ? "GITHUB_WEBHOOK_SECRET" : text(obj.secretEnv, "webhook.secretEnv");
  return { port, host, path, secretEnv };
}

const MAX_POLL_MS = 24 * 60 * 60 * 1000;

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function normalizeJobHook(raw: unknown): JobHookConfig | false {
  if (raw === undefined || raw === false) return false;
  const obj = record(raw, "jobHook");
  checkKeys(obj, JOB_HOOK_KEYS, "jobHook");
  const url = text(obj.url, "jobHook.url");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail("jobHook.url must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("jobHook.url must be an absolute http(s) URL");
  }
  const tokenEnv = obj.tokenEnv === undefined ? "FACTORY_HOOK_TOKEN" : text(obj.tokenEnv, "jobHook.tokenEnv");
  const timeoutMs = obj.timeoutMs === undefined ? 10_000 : obj.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < JOB_HOOK_MIN_TIMEOUT_MS ||
    timeoutMs > JOB_HOOK_MAX_TIMEOUT_MS
  ) {
    fail(`jobHook.timeoutMs must be a whole number between ${JOB_HOOK_MIN_TIMEOUT_MS} and ${JOB_HOOK_MAX_TIMEOUT_MS}`);
  }
  return { url, tokenEnv, timeoutMs };
}

export function normalizeConfig(raw: unknown): Config {
  if (raw === undefined || raw === null) fail("no options given; set repo and rules under the plugin's options");
  const obj = record(raw, "options");
  checkKeys(obj, TOP_KEYS, "options");

  const repo = text(obj.repo, "repo");
  if (!REPO_RE.test(repo)) fail('repo must look like "owner/name"');

  if (!Array.isArray(obj.rules) || obj.rules.length === 0) fail("rules must be a non-empty array");

  const pollMs = obj.poll === undefined ? 60_000 : parseDurationMs(obj.poll);
  if (pollMs === undefined) fail('poll must be a duration such as "30s", "2m", 60, or false');
  if (pollMs !== false && pollMs < 5_000) fail("poll must be at least 5 seconds");
  if (pollMs !== false && pollMs > MAX_POLL_MS) fail("poll must be at most 24 hours");

  const maxConcurrent = obj.maxConcurrent === undefined ? 1 : obj.maxConcurrent;
  if (typeof maxConcurrent !== "number" || !Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    fail("maxConcurrent must be a whole number of at least 1");
  }

  let stopLabel: string | false;
  if (obj.stopLabel === undefined) stopLabel = "stop-all";
  else if (obj.stopLabel === false || obj.stopLabel === null) stopLabel = false;
  else stopLabel = text(obj.stopLabel, "stopLabel");

  const existing = obj.existing === undefined ? "ignore" : obj.existing;
  if (existing !== "ignore" && existing !== "trigger") fail('existing must be "ignore" or "trigger"');

  const defaultWorktree = bool(obj.worktree, "worktree", false);
  const usedIds = new Set<string>();
  const rules = obj.rules.map((rule, i) => normalizeRule(rule, i, defaultWorktree, usedIds));
  if (stopLabel !== false) {
    for (const [i, rule] of rules.entries()) {
      if (rule.label.toLowerCase() === stopLabel.toLowerCase()) {
        fail(`rules[${i}].label must not be the same as stopLabel "${stopLabel}": the rule could never start`);
      }
    }
  }

  const tokenEnv = obj.tokenEnv === undefined ? "GITHUB_TOKEN" : text(obj.tokenEnv, "tokenEnv");
  const apiBase = (obj.apiBase === undefined ? "https://api.github.com" : text(obj.apiBase, "apiBase")).replace(/\/+$/, "");
  let parsedBase: URL;
  try {
    parsedBase = new URL(apiBase);
  } catch {
    fail("apiBase must be a URL such as https://api.github.com");
  }
  if (parsedBase.protocol !== "https:" && !(parsedBase.protocol === "http:" && isLoopback(parsedBase.hostname))) {
    fail("apiBase must use https (plain http is allowed only for localhost)");
  }

  return {
    repo,
    rules,
    pollMs,
    maxConcurrent,
    stopLabel,
    existing,
    webhook: normalizeWebhook(obj.webhook),
    jobHook: normalizeJobHook(obj.jobHook),
    tokenEnv,
    apiBase,
  };
}

export function isKind(value: unknown): value is Kind {
  return value === "issue" || value === "pull_request";
}
