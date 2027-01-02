/**
 * `percheron decisions` as it is typed, with the spec outside the repository
 * the engagement works on: a spec beside a clone, naming it with
 * `adapters.local-subagent.repoRoot`. What is pinned here is where a cited
 * basis is read (that repository, whatever the current directory is and
 * wherever the spec sits) and that git failing is an error, never "the file
 * is gone".
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));
const pin = (line: number, text: string) => ({ line, sha256: createHash("sha256").update(text.trim()).digest("hex").slice(0, 16) });

let root: string;
let repo: string;

const CITED = "Article 233: a hold lapses after seven days.";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "percheron-cli-decisions-"));
  repo = join(root, "toolshed");
  await mkdir(join(root, "roles"), { recursive: true });
  await mkdir(join(repo, ".percheron"), { recursive: true });
  // The spec, its plan and its contract are beside the clone, in a directory that is no repository.
  await writeFile(join(root, "plan.yaml"), 'workplanVersion: "0.1"\ndefaults: { base: main }\nnodes:\n  - key: n1\n    title: Node one\n    branch: impl/n1\n');
  await writeFile(join(root, "roles", "implementer.md"), "do the work\n");
  await writeFile(
    join(root, "engagement.yaml"),
    [
      'specVersion: "0.1"',
      "engagement: { name: smoke }",
      "adapters:",
      "  local-subagent:",
      "    repoRoot: toolshed",
      "work:",
      "  provider: workplan",
      "  config: { file: plan.yaml }",
      "roles:",
      "  implementer: { adapter: local-subagent, model: sonnet }",
      "pipeline:",
      "  entry: implement",
      "  guards: { maxRounds: 3, maxHops: 16 }",
      "  steps:",
      "    - { id: implement, kind: agent, role: implementer, contract: roles/implementer.md, produces: [report], on: { done: node-done, failed: escalate } }",
      "",
    ].join("\n"),
  );
  const git = (...a: string[]) => run("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { cwd: repo });
  await git("init", "-q", "-b", "main");
  await writeFile(join(repo, ".gitignore"), ".percheron/\n");
  await writeFile(join(repo, "constitution.md"), "# Constitution\n\nArticle 1.\n");
  await writeFile(join(repo, "gone.md"), "a line that is cited\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "one");
  // The node's branch has the cited line; `main` does not, and `gone.md` is deleted on the branch.
  await git("checkout", "-q", "-b", "impl/n1");
  await writeFile(join(repo, "constitution.md"), `# Constitution\n\nArticle 1.\n${CITED}\n`);
  await git("rm", "-q", "gone.md");
  await git("add", ".");
  await git("commit", "-q", "-m", "two");
  await git("checkout", "-q", "main");

  const decision = (id: string, cite: string, at: { line: number; sha256: string }) => ({
    ref: { kind: "decision", id: `smoke/n1/${id}`, version: "1" },
    class: "naming",
    scope: { level: "node", ref: { kind: "node", id: "smoke/n1" } },
    question: `${id}?`,
    options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }],
    choice: "x",
    basis: [{ cite, pin: at }],
    confidence: "low",
    reversibility: "cheap",
    claimedDependents: [],
    madeBy: { role: "implementer", run: { kind: "run", id: "r" } },
    decidedAt: "2027-01-02T00:00:00Z",
  });
  await writeFile(
    join(repo, ".percheron", "ledger-smoke.json"),
    JSON.stringify({
      ledgerVersion: 1,
      nodes: { n1: { nodeKey: "n1", stepId: "implement", round: 0, hops: 1, refs: { branch: "impl/n1", base: "main" }, spend: {}, history: [] } },
      events: [
        {
          at: "2027-01-02T00:00:00Z",
          event: { kind: "decided", nodeKey: "n1", stepId: "implement", decisions: [decision("expiry", "constitution.md:4", pin(4, CITED)), decision("kept", "gone.md:1", pin(1, "a line that is cited"))] },
        },
      ],
    }),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function decisions(cwd: string, spec: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(process.execPath, [CLI, "decisions", spec, ...args], { cwd }).then(
    (r) => ({ code: 0, ...r }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: typeof e.code === "number" ? e.code : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
}

/** What is true of the fixture wherever the command is typed: one basis holds on the node's branch, one file is gone there. */
function assertReadInTheRepository(got: { code: number; stdout: string; stderr: string }, where: string): void {
  assert.equal(got.code, 0, `${where}: ${got.stderr}`);
  assert.match(got.stdout, /2 decision\(s\) awaiting a ruling/, where);
  assert.doesNotMatch(got.stdout, /basis constitution\.md:4:/, `${where}: the line is on the node's branch and reads as it did`);
  assert.match(got.stdout, /basis gone\.md:1: the file is no longer there/, `${where}: a file the branch deleted is still said to be gone`);
  assert.match(got.stdout, /· 1 whose cited basis has changed/, where);
}

test("cli decisions: a cited basis is read in the repository the adapter names, with the spec beside it", async () => {
  assertReadInTheRepository(await decisions(root, "engagement.yaml"), "from the spec's directory");
  const stale = await decisions(root, "engagement.yaml", "--stale", "--json");
  assert.equal(stale.code, 0, stale.stderr);
  const listed = JSON.parse(stale.stdout) as Array<{ record: { ref: { id: string } }; basisNow: Array<{ cite: string; standing: string }> }>;
  assert.deepEqual(listed.map((d) => [d.record.ref.id, d.basisNow]), [["smoke/n1/kept", [{ cite: "gone.md:1", standing: "gone" }]]]);
});

test("cli decisions: the current directory does not decide where a basis is read", async () => {
  assertReadInTheRepository(await decisions(tmpdir(), join(root, "engagement.yaml")), "from a directory that is neither the spec's nor the repository's");
  assertReadInTheRepository(await decisions(repo, join("..", "engagement.yaml")), "from inside the repository");
});

test("cli decisions: a spec that sits in another repository is not read from that one", async () => {
  // The spec's directory becomes a repository of its own, with a `constitution.md` that says something else.
  const git = (...a: string[]) => run("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { cwd: root });
  await git("init", "-q", "-b", "main");
  await writeFile(join(root, "constitution.md"), "another document\n");
  await writeFile(join(root, ".gitignore"), "toolshed/\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "the spec's own repository");
  try {
    assertReadInTheRepository(await decisions(root, "engagement.yaml"), "with the spec in a repository of its own");
  } finally {
    await rm(join(root, ".git"), { recursive: true, force: true });
    await rm(join(root, "constitution.md"), { force: true });
    await rm(join(root, ".gitignore"), { force: true });
  }
});

test("cli decisions: git failing is an error and is not read as a file that is gone", async () => {
  // No repository at `repoRoot` any more: git cannot look, which says nothing about the files.
  await rename(join(repo, ".git"), join(repo, "dot-git"));
  try {
    const got = await decisions(root, "engagement.yaml");
    assert.equal(got.code, 1, "the command does not exit 0 when it could not read what it was asked about");
    assert.doesNotMatch(got.stdout, /the file is no longer there/);
    assert.doesNotMatch(got.stdout, /whose cited basis has changed/);
    assert.match(got.stdout, /basis constitution\.md:4: could not be read \(git .* failed in .*toolshed: .*not a git repository/);
    assert.match(got.stderr, /percheron: decisions: 2 cited basis line\(s\) could not be read, so nothing is said about whether they changed: git .*not a git repository/);
    // The decisions are still listed: a ruling does not wait on git.
    assert.match(got.stdout, /2 decision\(s\) awaiting a ruling/);
    const stale = await decisions(root, "engagement.yaml", "--stale", "--json");
    assert.equal(stale.code, 1);
    assert.deepEqual(JSON.parse(stale.stdout), [], "what could not be read is not listed as stale");
    const all = await decisions(root, "engagement.yaml", "--json");
    const standings = (JSON.parse(all.stdout) as Array<{ stale: boolean; basisNow: Array<{ standing: string; error?: string }> }>).map((d) => [d.stale, d.basisNow[0]!.standing, typeof d.basisNow[0]!.error]);
    assert.deepEqual(standings, [[false, "unread", "string"], [false, "unread", "string"]]);
  } finally {
    await rename(join(repo, "dot-git"), join(repo, ".git"));
  }
  await access(join(repo, ".git"));
});

test("cli trace: --out is the caller's path, not one beside the spec", async () => {
  // The same assumption in another command: the runtime changes directory to the spec's, and `--out` was read after it.
  const work = join(root, "elsewhere");
  await mkdir(work, { recursive: true });
  const got = await run(process.execPath, [CLI, "trace", join("..", "engagement.yaml"), "--out", "traced"], { cwd: work });
  assert.match(got.stdout, /written to /);
  await access(join(work, "traced", "TraceRun.tla"));
  await assert.rejects(access(join(root, "traced")), "nothing is written beside the spec");
});
