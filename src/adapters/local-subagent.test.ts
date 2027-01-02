/**
 * local-subagent adapter: confinement (deny rules + sweep/quarantine), limit
 * flags, limit-hit mapping, deadline kill. A fake `claude` binary stands in
 * for the real one — the guarantees under test are the ADAPTER's, and they
 * must hold no matter what the executor does.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalSubagentAdapter, parseExitDeclaration } from "./local-subagent.js";
import type { TaskRequest, TaskStatus } from "../contracts/adapter.js";
import { READ_ONLY_TOOLS } from "./headless.js";

const execFileAsync = promisify(execFile);

let root: string;
let repo: string;
let fakeClaude: string;

/**
 * The fake executor. Behaviour is driven by env (set per test before
 * createTask; the detached child inherits it):
 *   FAKE_STRAY=<abs path>     write a stray file there (an escape)
 *   FAKE_CLOBBER=<abs path>   overwrite a tracked file there (an escape)
 *   FAKE_SUBTYPE=<subtype>    emit that result subtype instead of success
 *   FAKE_SLEEP=<seconds>      sleep before exiting (deadline test)
 * It records its argv to <artifactsDir>/argv.txt and writes report.md.
 */
const FAKE = `#!/bin/bash
set -u
add_dir=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--add-dir" ]; then add_dir="$a"; fi
  prev="$a"
done
printf '%s\\n' "$@" > "$add_dir/argv.txt"
[ -n "\${FAKE_SLEEP:-}" ] && sleep "$FAKE_SLEEP"
[ -n "\${FAKE_STRAY:-}" ] && { mkdir -p "$(dirname "$FAKE_STRAY")"; echo stray > "$FAKE_STRAY"; }
[ -n "\${FAKE_CLOBBER:-}" ] && echo clobbered > "$FAKE_CLOBBER"
echo "in-workspace work" > ./work.txt
echo "# report" > "$add_dir/report.md"
if [ -n "\${FAKE_SUBTYPE:-}" ]; then
  printf '{"type":"result","subtype":"%s","is_error":true,"num_turns":7,"total_cost_usd":0.42,"duration_ms":10,"errors":[]}' "$FAKE_SUBTYPE"
else
  printf '{"type":"result","subtype":"success","is_error":false,"num_turns":3,"total_cost_usd":0.05,"duration_ms":10,"result":"ok {\\\\"exit\\\\":\\\\"done\\\\",\\\\"summary\\\\":\\\\"did it\\\\"}"}'
fi
`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "percheron-adapter-"));
  repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "README.md"), "hello\n");
  await writeFile(join(repo, "src", "a.txt"), "original\n");
  await writeFile(join(repo, ".gitignore"), ".percheron/\n");
  const git = (...a: string[]) => execFileAsync("git", a, { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  await git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
  fakeClaude = join(root, "claude");
  await writeFile(fakeClaude, FAKE);
  await chmod(fakeClaude, 0o755);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

function adapter() {
  return new LocalSubagentAdapter({ repoRoot: repo, claudeBin: fakeClaude });
}

function request(key: string, extra: Partial<TaskRequest> = {}): TaskRequest {
  return {
    idempotencyKey: `t/${key}/${Math.random()}`,
    role: "implementer",
    contractRef: "roles/implementer.md",
    context: { key, briefRefs: [], facts: {} },
    workspace: { id: key, kind: "worktree", location: "" },
    produces: ["report"],
    ...extra,
  };
}

async function settle(a: LocalSubagentAdapter, ref: { adapterId: string; id: string }, ms = 10_000): Promise<TaskStatus> {
  const until = Date.now() + ms;
  for (;;) {
    const s = await a.status(ref);
    if (s.state === "exited") return s;
    if (Date.now() > until) throw new Error("task did not exit in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  return async () => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(vars)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

test("deny rules fence every top-level entry of the main checkout except the state dir", async () => {
  const rules = await adapter().confinementDenyRules();
  const real = (await execFileAsync("realpath", [repo])).stdout.trim();
  assert.ok(rules.includes(`Edit(//${real.slice(1)}/README.md)`), rules.join("\n"));
  assert.ok(rules.includes(`Edit(//${real.slice(1)}/src/**)`));
  assert.ok(rules.includes(`Edit(//${real.slice(1)}/.git/**)`));
  assert.ok(!rules.some((r) => r.includes(".percheron")), "state dir must stay writable");
});

test("flags: limits become --max-budget-usd/--max-turns; prompts denied; deny rules passed as settings", async () => {
  const a = adapter();
  const ws = await a.provisionWorkspace("flags");
  const ref = await a.createTask(
    request("flags", { workspace: ws, limits: { usd: 1.234, maxTurns: 12, timeoutMs: 60_000 } }),
  );
  const s = await settle(a, ref);
  assert.equal(s.state, "exited");
  const report = s.state === "exited" ? s.result.artifacts.find((x) => x.kind === "report") : undefined;
  assert.ok(report);
  const argv = (await readFile(join(report.ref, "..", "argv.txt"), "utf8")).split("\n");
  const flag = (f: string) => argv[argv.indexOf(f) + 1];
  assert.equal(flag("--max-budget-usd"), "1.23");
  assert.equal(flag("--max-turns"), "12");
  assert.equal(flag("--permission-prompts"), "none");
  const settings = JSON.parse(flag("--settings") ?? "{}") as { permissions?: { deny?: string[] } };
  assert.ok((settings.permissions?.deny ?? []).some((r) => r.endsWith("/src/**)")));
  if (s.state === "exited") {
    assert.equal(s.result.exit, "done");
    assert.equal(s.result.violations, undefined);
    assert.equal(s.result.spend.usd, 0.05);
  }
  await a.releaseWorkspace(ws);
});

test(
  "sweep: a stray file in the main checkout fails the task, is quarantined, and the checkout is restored",
  withEnv({ FAKE_STRAY: "", FAKE_CLOBBER: "" }, async () => {
    process.env["FAKE_STRAY"] = join(repo, "src", "escaped.kt");
    process.env["FAKE_CLOBBER"] = join(repo, "src", "a.txt");
    const a = adapter();
    const ws = await a.provisionWorkspace("escape");
    const ref = await a.createTask(request("escape", { workspace: ws }));
    const s = await settle(a, ref);
    assert.equal(s.state, "exited");
    if (s.state !== "exited") return;
    assert.equal(s.result.exit, "failed", "escaping task must not pass");
    assert.equal(s.result.violations?.length, 1);
    assert.match(s.result.violations?.[0] ?? "", /workspace-escape: 2 path\(s\)/);
    assert.match(s.result.violations?.[0] ?? "", /src\/escaped\.kt/);
    assert.match(s.result.violations?.[0] ?? "", /src\/a\.txt/);
    // Main checkout restored.
    assert.ok(!existsSync(join(repo, "src", "escaped.kt")), "stray file still in main checkout");
    assert.equal(await readFile(join(repo, "src", "a.txt"), "utf8"), "original\n");
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: repo });
    assert.equal(stdout.trim(), "", `main checkout dirty after sweep:\n${stdout}`);
    // Evidence kept.
    const q = join(repo, ".percheron", "quarantine", ref.id);
    assert.equal(await readFile(join(q, "src", "escaped.kt"), "utf8"), "stray\n");
    assert.equal(await readFile(join(q, "src", "a.txt"), "utf8"), "clobbered\n");
    // In-workspace work untouched; artifacts still collected.
    assert.ok(existsSync(join(ws.location, "work.txt")));
    assert.equal(s.result.artifacts.length, 1);
    // Idempotent: a second status() returns the same verdict from disk.
    const again = await a.status(ref);
    assert.deepEqual(again, s);
    await a.releaseWorkspace(ws);
  }),
);

test(
  "sweep ignores pre-existing dirt: only what appeared since dispatch counts",
  withEnv({}, async () => {
    await writeFile(join(repo, "preexisting.txt"), "was here\n");
    try {
      const a = adapter();
      const ws = await a.provisionWorkspace("dirt");
      const ref = await a.createTask(request("dirt", { workspace: ws }));
      const s = await settle(a, ref);
      assert.ok(s.state === "exited" && s.result.exit === "done" && !s.result.violations);
      assert.ok(existsSync(join(repo, "preexisting.txt")), "sweep must not touch pre-existing files");
      await a.releaseWorkspace(ws);
    } finally {
      await rm(join(repo, "preexisting.txt"), { force: true });
    }
  }),
);

test(
  "limit hits are named: error_max_turns → failed with a max-turns violation",
  withEnv({ FAKE_SUBTYPE: "error_max_turns" }, async () => {
    const a = adapter();
    const ws = await a.provisionWorkspace("turns");
    const ref = await a.createTask(request("turns", { workspace: ws, limits: { maxTurns: 7 } }));
    const s = await settle(a, ref);
    assert.ok(s.state === "exited");
    assert.equal(s.result.exit, "failed");
    assert.match(s.result.violations?.[0] ?? "", /^max-turns: run stopped at 7 turns \(limit 7\)/);
    assert.equal(s.result.spend.usd, 0.42, "spend is still accounted on a limit stop");
    await a.releaseWorkspace(ws);
  }),
);

test(
  "limit hits are named: error_max_budget_usd → failed with a max-budget-usd violation",
  withEnv({ FAKE_SUBTYPE: "error_max_budget_usd" }, async () => {
    const a = adapter();
    const ws = await a.provisionWorkspace("budget");
    const ref = await a.createTask(request("budget", { workspace: ws, limits: { usd: 0.4 } }));
    const s = await settle(a, ref);
    assert.ok(s.state === "exited");
    assert.equal(s.result.exit, "failed");
    assert.match(s.result.violations?.[0] ?? "", /^max-budget-usd: run stopped at \$0\.42 \(limit \$0\.40\)/);
    await a.releaseWorkspace(ws);
  }),
);

test(
  "deadline: a task past limits.timeoutMs is killed and exits failed with a timeout violation",
  withEnv({ FAKE_SLEEP: "30" }, async () => {
    const a = adapter();
    const ws = await a.provisionWorkspace("slow");
    const ref = await a.createTask(request("slow", { workspace: ws, limits: { timeoutMs: 300 } }));
    const first = await a.status(ref);
    assert.equal(first.state, "running");
    const s = await settle(a, ref, 5_000);
    assert.ok(s.state === "exited");
    assert.equal(s.result.exit, "failed");
    assert.match(s.result.violations?.[0] ?? "", /^timeout: killed after exceeding 300ms/);
    await a.releaseWorkspace(ws);
  }),
);

test("read-only: the looking tools plus one write rule scoped to the task's own artifacts dir, and no edit mode", async () => {
  const a = adapter();
  const ws = await a.provisionWorkspace("ro");
  const ref = await a.createTask(request("ro", { workspace: ws, readOnly: true, role: "reviewer", produces: ["report"] }));
  const s = await settle(a, ref);
  assert.ok(s.state === "exited");
  const report = s.result.artifacts.find((x) => x.kind === "report");
  assert.ok(report, "the reviewer's deliverable is collected");
  const artifactsDir = join(report.ref, "..");
  const argv = (await readFile(join(artifactsDir, "argv.txt"), "utf8")).split("\n");
  const tools = (argv[argv.indexOf("--allowedTools") + 1] ?? "").split(",");
  assert.deepEqual(tools, [...READ_ONLY_TOOLS, `Edit(//${artifactsDir.slice(1)}/**)`]);
  assert.equal(argv.includes("--permission-mode"), false, "no acceptEdits for a read-only task");
  assert.deepEqual(a.info().guarantees, { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "sweep" });
  // A worktree under any key, at any commit: what a replay stands on.
  assert.equal(a.info().detachedWorkspaces, true);
  await a.releaseWorkspace(ws);
});

test("parseExitDeclaration: a real parse, so braces inside the summary do not hide the exit", () => {
  // The rerun benchmark's my-account round 0: an honest `done` whose summary
  // named a URL template. The old brace-free regex found nothing → `failed`.
  const withBraces =
    'Finished. {"exit":"done","summary":"GET /api/neighbors/{id}/account, tests cite INV-MYAC-1 to 14 (12 doesn\'t exist); committed as f05e798."}';
  assert.deepEqual(parseExitDeclaration(withBraces), {
    exit: "done",
    summary: "GET /api/neighbors/{id}/account, tests cite INV-MYAC-1 to 14 (12 doesn't exist); committed as f05e798.",
  });

  // The LAST declaration wins when the transcript quotes the format first.
  const quotedThenReal =
    'The format is {"exit":"done"|"handoff"|"blocked"|"failed","summary":"<one sentence>"}. {"exit":"blocked","summary":"need a ruling"}';
  assert.equal(parseExitDeclaration(quotedThenReal)?.exit, "blocked");

  // Plain case still works; an illegal kind or no declaration is null (→ failed).
  assert.equal(parseExitDeclaration('ok {"exit":"handoff","summary":"did it"}')?.exit, "handoff");
  assert.equal(parseExitDeclaration('{"exit":"success","summary":"not a legal kind"}'), null);
  assert.equal(parseExitDeclaration("no declaration here { } }"), null);
});

test("a worktree left on another branch by other work is refused, not reused", async () => {
  const a = new LocalSubagentAdapter({ repoRoot: repo, stateDir: join(repo, ".percheron"), claudeBin: fakeClaude });
  await a.provisionWorkspace("shared-key", { branch: "first/shared-key", base: "main" });
  const again = await a.provisionWorkspace("shared-key", { branch: "first/shared-key", base: "main" });
  assert.ok(existsSync(again.location), "the same work gets its worktree back");
  await assert.rejects(a.provisionWorkspace("shared-key", { branch: "second/shared-key", base: "main" }), /is on branch "first\/shared-key".*own .*stateDir/s);
});

test(
  "sweep: a file a person writes in the main checkout while a read-only task runs is left alone and nobody is blamed (#49)",
  withEnv({ FAKE_SLEEP: "0.4" }, async () => {
    const a = adapter();
    const ws = await a.provisionWorkspace("reader");
    const ref = await a.createTask(request("reader", { workspace: ws, readOnly: true, role: "reviewer" }));
    // The operator writes the next engagement's spec while the reviewer is reading.
    await writeFile(join(repo, "next-spec.yaml"), "name: next\n");
    try {
      const s = await settle(a, ref);
      assert.ok(s.state === "exited");
      assert.equal(s.result.exit, "done", `a task that cannot write is not failed for a file it cannot have written: ${s.result.violations?.join("; ")}`);
      assert.equal(s.result.violations, undefined);
      assert.equal(await readFile(join(repo, "next-spec.yaml"), "utf8"), "name: next\n", "the person's file is where they put it");
      assert.ok(!existsSync(join(repo, ".percheron", "quarantine", ref.id)));
    } finally {
      await rm(join(repo, "next-spec.yaml"), { force: true });
      await a.releaseWorkspace(ws);
    }
  }),
);

test(
  "sweep: the provider's own state file, rewritten during a task, is never quarantined or put back (#49)",
  withEnv({ FAKE_SLEEP: "0.4" }, async () => {
    // Tracked in git and clean at dispatch, as the work plan's sidecar was when three tasks were failed for it.
    const state = join(repo, "plan.yaml.state.json");
    const git = (...args: string[]) => execFileAsync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo });
    await writeFile(state, '{"nodes":{}}\n');
    await git("add", "plan.yaml.state.json");
    await git("commit", "-q", "-m", "state");
    try {
      const a = new LocalSubagentAdapter({ repoRoot: repo, claudeBin: fakeClaude, harnessPaths: [state] });
      const ws = await a.provisionWorkspace("writer");
      const ref = await a.createTask(request("writer", { workspace: ws }));
      await writeFile(state, '{"nodes":{"writer":{"state":"building"}}}\n'); // the controller records a transition
      const s = await settle(a, ref);
      assert.ok(s.state === "exited");
      assert.equal(s.result.exit, "done", s.result.violations?.join("; ") ?? "");
      assert.equal(await readFile(state, "utf8"), '{"nodes":{"writer":{"state":"building"}}}\n', "the provider's record stands");
      await a.releaseWorkspace(ws);

      // Without being told, the adapter cannot know whose file it is: this is what happened.
      const blind = adapter();
      const ws2 = await blind.provisionWorkspace("writer2");
      await git("commit", "-q", "-am", "state moved");
      const ref2 = await blind.createTask(request("writer2", { workspace: ws2 }));
      await writeFile(state, '{"nodes":{"writer2":{"state":"building"}}}\n');
      const s2 = await settle(blind, ref2);
      assert.ok(s2.state === "exited");
      assert.match(s2.result.violations?.[0] ?? "", /workspace-escape: 1 path\(s\).*plan\.yaml\.state\.json.*If you did not write them, a person did/s);
      await blind.releaseWorkspace(ws2);
    } finally {
      await git("rm", "-q", "-f", "--ignore-unmatch", "plan.yaml.state.json").catch(() => {});
      await git("commit", "-q", "-m", "state removed").catch(() => {});
    }
  }),
);

test("updateBase: the base is merged into the node's branch in its worktree; a conflict is undone and named (#52)", async () => {
  const a = adapter();
  // The adapter's merge is a commit, made as whoever git is configured for on the machine. A machine with no
  // identity (a CI runner) cannot make one: that is an error naming git's reason, never a conflict with no files.
  const ident = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;
  const saved = ident.map((k) => process.env[k]);
  for (const k of ident) process.env[k] = k.endsWith("EMAIL") ? "t@t" : "t";
  try {
    await updateBaseCases(a);
  } finally {
    ident.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  }
});

async function updateBaseCases(a: LocalSubagentAdapter): Promise<void> {
  const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd });
  const ws = await a.provisionWorkspace("based", { branch: "impl/based", base: "main" });
  await writeFile(join(ws.location, "mine.txt"), "mine\n");
  await git(ws.location, "add", "mine.txt");
  await git(ws.location, "commit", "-q", "-m", "work");

  assert.deepEqual(await a.updateBase("based", { branch: "impl/based", base: "main" }).then((r) => [r.merged, r.from === r.to, r.mergeRef]), [true, true, "main"], "nothing new on the base: nothing to do");

  // A sibling merges into main.
  await writeFile(join(repo, "sibling.txt"), "sibling\n");
  await git(repo, "add", "sibling.txt");
  await git(repo, "commit", "-q", "-m", "sibling merged");
  const merged = await a.updateBase("based", { branch: "impl/based", base: "main" });
  assert.equal(merged.merged, true);
  assert.notEqual(merged.to, merged.from);
  assert.ok(existsSync(join(ws.location, "sibling.txt")), "the branch now holds what the base gained");
  assert.ok(existsSync(join(ws.location, "mine.txt")));

  // The base and the branch change the same line.
  await writeFile(join(repo, "sibling.txt"), "base says this\n");
  await git(repo, "commit", "-q", "-am", "base edits");
  await writeFile(join(ws.location, "sibling.txt"), "branch says that\n");
  await git(ws.location, "commit", "-q", "-am", "branch edits");
  const clash = await a.updateBase("based", { branch: "impl/based", base: "main" });
  assert.deepEqual({ merged: clash.merged, conflicts: clash.conflicts, same: clash.from === clash.to }, { merged: false, conflicts: ["sibling.txt"], same: true });
  assert.equal((await git(ws.location, "status", "--porcelain", "--untracked-files=no")).stdout.trim(), "", "the failed merge was undone");

  await assert.rejects(a.updateBase("based", { branch: "impl/other", base: "main" }), /is on "impl\/based", not on its branch "impl\/other"/);
  await writeFile(join(ws.location, "mine.txt"), "half done\n");
  await assert.rejects(a.updateBase("based", { branch: "impl/based", base: "main" }), /has uncommitted changes/);
  await assert.rejects(a.updateBase("nobody", { branch: "impl/nobody", base: "main" }), /has no worktree/);
  await a.releaseWorkspace(ws);
}

test("a base branch the repository does not have is refused with what to set, not with git's error (#58)", async () => {
  const a = adapter();
  await assert.rejects(a.provisionWorkspace("nobase", { branch: "impl/nobase", base: "master" }), /the base branch "master" does not exist.*work\.config\.base.*this repository has `main`/s);
  // A branch that already exists is the node's earlier work: its worktree is put back on it.
  const ws = await a.provisionWorkspace("again", { branch: "impl/again", base: "main" });
  await a.releaseWorkspace(ws);
  const back = await a.provisionWorkspace("again", { branch: "impl/again", base: "main" });
  assert.ok(existsSync(back.location));
  await a.releaseWorkspace(back);
});
