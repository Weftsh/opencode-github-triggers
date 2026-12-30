import { describe, expect, test } from "bun:test";
import { GitHubClient, GitHubError } from "../src/github.ts";

type Reply = { status?: number; body: unknown };
type Seen = { url: string; headers: Record<string, string>; init?: RequestInit };

function fakeFetch(replies: Record<string, Reply | Reply[]>, seen: Seen[] = []) {
  const queues = new Map<string, Reply[]>();
  for (const [key, value] of Object.entries(replies)) queues.set(key, Array.isArray(value) ? [...value] : [value]);
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, init });
    const path = url.replace("https://api.example.test", "");
    const queue = queues.get(path);
    if (!queue || queue.length === 0) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as typeof fetch;
  return impl;
}

const issue = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  html_url: `https://github.com/o/r/issues/${number}`,
  state: "open",
  labels: [{ name: "building" }],
  user: { login: "alice" },
  ...over,
});

const pull = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  html_url: `https://github.com/o/r/pull/${number}`,
  state: "open",
  labels: [{ name: "needs-qa" }, "urgent"],
  draft: false,
  user: { login: "bob" },
  head: { sha: "f".repeat(40), ref: "feature", repo: { full_name: "o/r" } },
  ...over,
});

describe("GitHubClient", () => {
  test("lists open issues and pull requests with normalised fields", async () => {
    const seen: Seen[] = [];
    const client = new GitHubClient(
      "o/r",
      "secret-token",
      "https://api.example.test/",
      fakeFetch(
        {
          "/repos/o/r/issues?state=open&per_page=100&page=1": {
            body: [issue(1), issue(2, { labels: ["building", "urgent"] }), { ...issue(3), pull_request: { url: "x" } }],
          },
          "/repos/o/r/pulls?state=open&per_page=100&page=1": {
            body: [
              pull(4),
              pull(5, { draft: true, head: { sha: "e".repeat(40), ref: "fork-branch", repo: { full_name: "someone/r" } } }),
              pull(6, { labels: [], head: { sha: "d".repeat(40), ref: "b", repo: null } }),
            ],
          },
        },
        seen,
      ),
    );

    const items = await client.listOpenItems();
    expect(items).toEqual([
      { kind: "issue", number: 1, title: "Issue 1", url: "https://github.com/o/r/issues/1", labels: ["building"], state: "open", author: "alice" },
      { kind: "issue", number: 2, title: "Issue 2", url: "https://github.com/o/r/issues/2", labels: ["building", "urgent"], state: "open", author: "alice" },
      {
        kind: "pull_request",
        number: 4,
        title: "PR 4",
        url: "https://github.com/o/r/pull/4",
        labels: ["needs-qa", "urgent"],
        state: "open",
        author: "bob",
        draft: false,
        sha: "f".repeat(40),
        headRef: "feature",
        fork: false,
      },
      {
        kind: "pull_request",
        number: 5,
        title: "PR 5",
        url: "https://github.com/o/r/pull/5",
        labels: ["needs-qa", "urgent"],
        state: "open",
        author: "bob",
        draft: true,
        sha: "e".repeat(40),
        headRef: "fork-branch",
        fork: true,
      },
      {
        kind: "pull_request",
        number: 6,
        title: "PR 6",
        url: "https://github.com/o/r/pull/6",
        labels: [],
        state: "open",
        author: "bob",
        draft: false,
        sha: "d".repeat(40),
        headRef: "b",
        fork: true,
      },
    ]);

    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request.headers.authorization).toBe("Bearer secret-token");
      expect(request.headers.accept).toBe("application/vnd.github+json");
      expect(request.headers["x-github-api-version"]).toBe("2022-11-28");
      expect(request.headers["user-agent"]).toBe("opencode-github-triggers");
      expect(request.init?.redirect).toBe("error");
      expect(request.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  test("normalises mixed labels and missing issue fields", async () => {
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({
        "/repos/o/r/issues?state=open&per_page=100&page=1": {
          body: [
            {
              number: 1,
              state: "open",
              labels: ["building", { name: "urgent" }, { name: 7 }, { name: null }, { other: "x" }, null, 12, { name: "ok" }],
            },
            { ...issue(2), labels: "building", title: undefined, html_url: undefined, user: null },
          ],
        },
        "/repos/o/r/pulls?state=open&per_page=100&page=1": { body: [] },
      }),
    );
    const items = await client.listOpenItems();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "issue",
      number: 1,
      title: "",
      url: "",
      labels: ["building", "urgent", "ok"],
      author: undefined,
    });
    expect(items[1]).toMatchObject({
      kind: "issue",
      number: 2,
      title: "",
      url: "",
      labels: [],
      author: undefined,
    });
  });

  test("normalises pull request head and draft edge cases", async () => {
    const withoutDraft = (() => {
      const { draft: _draft, ...rest } = pull(4);
      return rest;
    })();
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({
        "/repos/o/r/issues?state=open&per_page=100&page=1": { body: [] },
        "/repos/o/r/pulls?state=open&per_page=100&page=1": {
          body: [
            pull(1, { head: null }),
            pull(2, { head: { sha: "b".repeat(40), ref: "z", repo: null } }),
            pull(3, { head: { sha: "c".repeat(40), ref: "x", repo: { full_name: "O/R" } } }),
            withoutDraft,
            pull(5, { draft: undefined }),
          ],
        },
      }),
    );
    const items = await client.listOpenItems();
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({
      kind: "pull_request",
      number: 1,
      sha: "",
      headRef: undefined,
      fork: true,
      draft: false,
    });
    expect(items[1]).toMatchObject({ number: 2, sha: "b".repeat(40), headRef: "z", fork: true });
    expect(items[2]).toMatchObject({ number: 3, sha: "c".repeat(40), fork: false });
    expect(items[3]).toMatchObject({ number: 4, draft: false });
    expect(items[4]).toMatchObject({ number: 5, draft: false });
  });

  test("follows pages until a short page", async () => {
    const first = Array.from({ length: 100 }, (_, i) => issue(i + 1));
    const seen: Seen[] = [];
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch(
        {
          "/repos/o/r/issues?state=open&per_page=100&page=1": { body: first },
          "/repos/o/r/issues?state=open&per_page=100&page=2": { body: [issue(101)] },
          "/repos/o/r/pulls?state=open&per_page=100&page=1": { body: [pull(200)] },
        },
        seen,
      ),
    );
    const items = await client.listOpenItems();
    expect(items.filter((i) => i.kind === "issue")).toHaveLength(101);
    expect(seen.map((s) => new URL(s.url).pathname + new URL(s.url).search).slice(0, 2)).toEqual([
      "/repos/o/r/issues?state=open&per_page=100&page=1",
      "/repos/o/r/issues?state=open&per_page=100&page=2",
    ]);
  });

  test("a full last page costs one extra request that returns an empty list", async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => issue(i + 1));
    const seen: Seen[] = [];
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch(
        {
          "/repos/o/r/issues?state=open&per_page=100&page=1": { body: hundred },
          "/repos/o/r/issues?state=open&per_page=100&page=2": { body: [] },
          "/repos/o/r/pulls?state=open&per_page=100&page=1": { body: [] },
        },
        seen,
      ),
    );
    expect(await client.listOpenItems()).toHaveLength(100);
    expect(seen).toHaveLength(3);
  });

  test("stops at 20 pages per resource when every page is full", async () => {
    const replies: Record<string, Reply> = {};
    for (let page = 1; page <= 20; page++) {
      const issueBase = (page - 1) * 100;
      const pullBase = 10_000 + (page - 1) * 100;
      replies[`/repos/o/r/issues?state=open&per_page=100&page=${page}`] = {
        body: Array.from({ length: 100 }, (_, i) => issue(issueBase + i + 1)),
      };
      replies[`/repos/o/r/pulls?state=open&per_page=100&page=${page}`] = {
        body: Array.from({ length: 100 }, (_, i) => pull(pullBase + i + 1)),
      };
    }
    const seen: Seen[] = [];
    const client = new GitHubClient("o/r", "t", "https://api.example.test", fakeFetch(replies, seen));
    const items = await client.listOpenItems();
    expect(items.filter((item) => item.kind === "issue")).toHaveLength(2000);
    expect(items.filter((item) => item.kind === "pull_request")).toHaveLength(2000);
    expect(seen.filter((request) => request.url.includes("/issues?"))).toHaveLength(20);
    expect(seen.filter((request) => request.url.includes("/pulls?"))).toHaveLength(20);
    expect(seen).toHaveLength(40);
    expect(seen.some((request) => request.url.includes("page=21"))).toBe(false);
  });

  test("reports API errors with status and GitHub's message", async () => {
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({ "/repos/o/r/issues?state=open&per_page=100&page=1": { status: 403, body: { message: "API rate limit exceeded" } } }),
    );
    await expect(client.listOpenItems()).rejects.toThrow(GitHubError);
    await expect(client.listOpenItems()).rejects.toThrow("GitHub API 403: API rate limit exceeded");
  });

  test("reports a 401 with GitHub's message", async () => {
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({
        "/repos/o/r/issues?state=open&per_page=100&page=1": { status: 401, body: { message: "Bad credentials" } },
      }),
    );
    let caught: unknown;
    try {
      await client.listOpenItems();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitHubError);
    expect((caught as GitHubError).status).toBe(401);
    expect((caught as GitHubError).message).toBe("GitHub API 401: Bad credentials");
  });

  test("reports a 500 from the pulls endpoint", async () => {
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({
        "/repos/o/r/issues?state=open&per_page=100&page=1": { body: [] },
        "/repos/o/r/pulls?state=open&per_page=100&page=1": { status: 500, body: { message: "Server Error" } },
      }),
    );
    await expect(client.listOpenItems()).rejects.toThrow(GitHubError);
    await expect(client.listOpenItems()).rejects.toThrow("GitHub API 500: Server Error");
  });

  test("handles non-JSON errors and network failures", async () => {
    const htmlError = (async () => new Response("<html>bad gateway</html>", { status: 502 })) as unknown as typeof fetch;
    const client = new GitHubClient("o/r", "t", "https://api.example.test", htmlError);
    await expect(client.listOpenItems()).rejects.toThrow("GitHub API 502");

    const offline = (async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }) as unknown as typeof fetch;
    const offlineClient = new GitHubClient("o/r", "t", "https://api.example.test", offline);
    await expect(offlineClient.listOpenItems()).rejects.toThrow("GitHub request failed: getaddrinfo ENOTFOUND");
  });

  test("an unexpected non-array response fails clearly", async () => {
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({ "/repos/o/r/issues?state=open&per_page=100&page=1": { body: { message: "weird" } } }),
    );
    await expect(client.listOpenItems()).rejects.toThrow("unexpected response");
  });

  test("an unexpected non-array pulls response fails clearly", async () => {
    const client = new GitHubClient(
      "o/r",
      "t",
      "https://api.example.test",
      fakeFetch({
        "/repos/o/r/issues?state=open&per_page=100&page=1": { body: [] },
        "/repos/o/r/pulls?state=open&per_page=100&page=1": { body: { message: "weird" } },
      }),
    );
    await expect(client.listOpenItems()).rejects.toThrow(GitHubError);
    await expect(client.listOpenItems()).rejects.toThrow("unexpected response");
  });
});
