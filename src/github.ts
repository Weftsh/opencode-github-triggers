import type { Item } from "./types.ts";

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

type Fetch = typeof fetch;

function labelsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const label of raw) {
    if (typeof label === "string") out.push(label);
    else if (label && typeof label === "object" && typeof (label as { name?: unknown }).name === "string") {
      out.push((label as { name: string }).name);
    }
  }
  return out;
}

interface RawIssue {
  number: number;
  title: string;
  html_url: string;
  state: string;
  labels?: unknown;
  user?: { login?: string } | null;
  pull_request?: unknown;
}

interface RawPull {
  number: number;
  title: string;
  html_url: string;
  state: string;
  labels?: unknown;
  draft?: boolean;
  user?: { login?: string } | null;
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null } | null;
}

export class GitHubClient {
  private readonly repo: string;
  private readonly token: string;
  private readonly apiBase: string;
  private readonly fetchImpl: Fetch;
  private readonly perPage: number;

  constructor(repo: string, token: string, apiBase = "https://api.github.com", fetchImpl: Fetch = fetch) {
    this.repo = repo;
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.perPage = 100;
  }

  private async get<T>(path: string): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBase}${path}`, {
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "opencode-github-triggers",
        },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new GitHubError(0, `GitHub request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      let detail = "";
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) detail = `: ${body.message}`;
      } catch {
        // Body was not JSON; the status is enough.
      }
      throw new GitHubError(response.status, `GitHub API ${response.status}${detail}`);
    }
    return (await response.json()) as T;
  }

  private async pages<T>(resource: "issues" | "pulls"): Promise<T[]> {
    const all: T[] = [];
    // 20 pages of 100 is far beyond any reasonable open backlog and stops a runaway loop.
    for (let page = 1; page <= 20; page++) {
      const batch = await this.get<T[]>(`/repos/${this.repo}/${resource}?state=open&per_page=${this.perPage}&page=${page}`);
      if (!Array.isArray(batch)) throw new GitHubError(0, `GitHub returned an unexpected response for ${resource}`);
      all.push(...batch);
      if (batch.length < this.perPage) break;
    }
    return all;
  }

  /** Open issues (without pull requests) and open pull requests, newest API pages concatenated. */
  async listOpenItems(): Promise<Item[]> {
    const issues = await this.pages<RawIssue>("issues");
    const pulls = await this.pages<RawPull>("pulls");
    const repo = this.repo.toLowerCase();

    const out: Item[] = [];
    for (const issue of issues) {
      if (issue && issue.pull_request) continue; // the issues endpoint also lists pull requests
      out.push({
        kind: "issue",
        number: issue.number,
        title: issue.title ?? "",
        url: issue.html_url ?? "",
        labels: labelsOf(issue.labels),
        state: "open",
        author: issue.user?.login,
      });
    }
    for (const pull of pulls) {
      const headRepo = pull.head?.repo?.full_name;
      out.push({
        kind: "pull_request",
        number: pull.number,
        title: pull.title ?? "",
        url: pull.html_url ?? "",
        labels: labelsOf(pull.labels),
        state: "open",
        author: pull.user?.login,
        draft: Boolean(pull.draft),
        sha: pull.head?.sha ?? "",
        headRef: pull.head?.ref,
        fork: headRepo === undefined || headRepo === null ? true : headRepo.toLowerCase() !== repo,
      });
    }
    return out;
  }
}
