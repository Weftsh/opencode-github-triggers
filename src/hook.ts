import { createHash } from "node:crypto";
import type { Item, JobHookConfig, Kind, Rule } from "./types.ts";

/** Metadata-only trigger sent to a control-plane job hook. Never includes titles, bodies or diffs. */
export interface HookPayload {
  version: 1;
  delivery_id: string;
  repo: string;
  kind: Kind;
  number: number;
  rule: string;
  agent: string;
  label: string;
  head_sha: string;
  url: string;
}

export type HookOutcome = "accepted" | "retry" | "permanent";

export interface HookResult {
  outcome: HookOutcome;
  status?: number;
  detail?: string;
}

export interface HookSender {
  send(payload: HookPayload): Promise<HookResult>;
}

/**
 * Stable idempotency key for one rule/item/head attempt. Retries send the same id so the control
 * plane can deduplicate them; a different rule, item or pull request head produces a different id.
 */
export function deliveryId(input: {
  repo: string;
  rule: string;
  kind: Kind;
  number: number;
  headSha: string;
}): string {
  const canonical = JSON.stringify([input.repo, input.rule, input.kind, input.number, input.headSha]);
  return createHash("sha256").update(canonical).digest("hex");
}

export function hookPayload(input: { repo: string; rule: Rule; item: Item }): HookPayload {
  const headSha = input.item.kind === "pull_request" ? (input.item.sha ?? "") : "";
  return {
    version: 1,
    delivery_id: deliveryId({
      repo: input.repo,
      rule: input.rule.id,
      kind: input.item.kind,
      number: input.item.number,
      headSha,
    }),
    repo: input.repo,
    kind: input.item.kind,
    number: input.item.number,
    rule: input.rule.id,
    agent: input.rule.agent,
    label: input.rule.label,
    head_sha: headSha,
    url: input.item.url,
  };
}

/** Missing, empty and whitespace-only environment values count as no secret. */
export function hookSecretFromEnv(tokenEnv: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = env[tokenEnv];
  if (!secret || secret.trim() === "") return undefined;
  return secret;
}

export function classifyHookStatus(status: number): HookOutcome {
  if (status === 200 || status === 201 || status === 202 || status === 409) return "accepted";
  if (status === 429 || status >= 500) return "retry";
  return "permanent";
}

export class HttpHookSender implements HookSender {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: JobHookConfig,
    private readonly secret: string,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.fetchImpl = fetchImpl;
  }

  async send(payload: HookPayload): Promise<HookResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.config.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.secret}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      return {
        outcome: "retry",
        detail: `hook request failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const status = response.status;
    try {
      await response.body?.cancel();
    } catch {
      // Ignore body-cancel errors; the status code is all that matters.
    }
    const outcome = classifyHookStatus(status);
    if (outcome === "accepted") return { outcome, status };
    return {
      outcome,
      status,
      detail: `hook returned HTTP ${status}`,
    };
  }
}
