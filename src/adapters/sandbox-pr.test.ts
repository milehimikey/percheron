/** SandboxAdapter.openPullRequest: the GitHub calls, with no sandbox and no network. */

import { test } from "node:test";
import assert from "node:assert/strict";

import { SandboxAdapter, githubRepoOf, type SandboxDriver } from "./sandbox.js";

const driver: SandboxDriver = {
  id: "none",
  ensure: async () => {},
  exec: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 0 }),
  remove: async () => {},
};

function adapter(replies: Array<{ status: number; body: unknown }>, over: { repo?: string; gitToken?: string | null } = {}) {
  const calls: Array<{ url: string; method: string; auth: string | undefined; body: unknown }> = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), method: init?.method ?? "GET", auth: headers["authorization"], body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = replies.shift();
    if (!r) throw new Error("unscripted call");
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  const a = new SandboxAdapter({
    driver, image: "i", repo: over.repo ?? "https://github.com/acme/widgets.git", namePrefix: "t", stateDir: "/nowhere",
    ...(over.gitToken === null ? {} : { gitToken: over.gitToken ?? "tok" }), fetch: fake,
  });
  return { a, calls };
}
const ask = { branch: "work/n1", base: "main", title: "Node one", body: "merge me" };

test("githubRepoOf reads https and ssh clone URLs and refuses other remotes", () => {
  assert.equal(githubRepoOf("https://github.com/acme/widgets.git"), "acme/widgets");
  assert.equal(githubRepoOf("git@github.com:acme/widgets.git"), "acme/widgets");
  assert.equal(githubRepoOf("https://github.com/acme/widgets"), "acme/widgets");
  assert.equal(githubRepoOf("/origin.git"), null);
});

test("openPullRequest: creates the pull request with the adapter's token and returns its URL", async () => {
  const { a, calls } = adapter([{ status: 200, body: [] }, { status: 201, body: { html_url: "https://github.com/acme/widgets/pull/7" } }]);
  assert.equal(await a.openPullRequest("n1", ask), "https://github.com/acme/widgets/pull/7");
  assert.equal(calls[0]!.url, "https://api.github.com/repos/acme/widgets/pulls?state=open&head=acme%3Awork%2Fn1&base=main");
  assert.deepEqual([calls[1]!.method, calls[1]!.url], ["POST", "https://api.github.com/repos/acme/widgets/pulls"]);
  assert.deepEqual(calls[1]!.body, { title: "Node one", head: "work/n1", base: "main", body: "merge me" });
  assert.ok(calls.every((c) => c.auth === "Bearer tok"));
});

test("openPullRequest: an open pull request for the branch is returned, not duplicated", async () => {
  const { a, calls } = adapter([{ status: 200, body: [{ html_url: "https://github.com/acme/widgets/pull/3" }] }]);
  assert.equal(await a.openPullRequest("n1", ask), "https://github.com/acme/widgets/pull/3");
  assert.equal(calls.length, 1);
});

test("openPullRequest: a create that lost a race finds the winner; any other refusal is an error that says what GitHub said", async () => {
  const raced = adapter([{ status: 200, body: [] }, { status: 422, body: { message: "A pull request already exists" } }, { status: 200, body: [{ html_url: "https://github.com/acme/widgets/pull/9" }] }]);
  assert.equal(await raced.a.openPullRequest("n1", ask), "https://github.com/acme/widgets/pull/9");
  const refused = adapter([{ status: 200, body: [] }, { status: 403, body: { message: "Resource not accessible by personal access token" } }]);
  await assert.rejects(refused.a.openPullRequest("n1", ask), /GitHub answered 403 .*work\/n1 into main.*not accessible/);
  await assert.rejects(adapter([], { repo: "/origin.git" }).a.openPullRequest("n1", ask), /not a GitHub repository/);
  await assert.rejects(adapter([], { gitToken: null }).a.openPullRequest("n1", ask), /no git token/);
});
