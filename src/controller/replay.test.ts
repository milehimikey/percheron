/**
 * Replay, against a real git repository: the workspace is put back where the
 * case stood, the agent is handed what the original was, and the verdict is
 * the pipeline's own checks on what comes out.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Adapter, AdapterGuarantees, ExecResult, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { LedgerEventRecord } from "../contracts/ledger.js";
import { CASE_VERSION, filedCases } from "./cases.js";
import type { DispatchCase } from "./cases.js";
import { checksAfter, replayCase, replayLine } from "./replay.js";
import type { StepSpec } from "./spec.js";

const run = promisify(execFile);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };
const exists = (p: string) => access(p).then(() => true, () => false);

/** Worktrees of one real repository; a task is a function run in its workspace. */
class WorktreeAdapter implements Adapter {
  requests: TaskRequest[] = [];
  released: string[] = [];
  constructor(private readonly repo: string, private readonly work: (dir: string, request: TaskRequest) => Promise<TaskResult>) {}
  private results = new Map<string, TaskResult>();
  info() {
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const], guarantees: HARNESS };
  }
  async provisionWorkspace(nodeKey: string, opts?: { branch?: string; base?: string }): Promise<WorkspaceRef> {
    const location = join(this.repo, "..", `wt-${nodeKey}`);
    await run("git", ["worktree", "add", location, "-b", opts?.branch ?? nodeKey, opts?.base ?? "main"], { cwd: this.repo });
    return { id: nodeKey, kind: "worktree", location };
  }
  async releaseWorkspace(ws: WorkspaceRef) {
    this.released.push(ws.id);
    await run("git", ["worktree", "remove", "--force", ws.location], { cwd: this.repo });
  }
  async createTask(request: TaskRequest): Promise<TaskRef> {
    this.requests.push(request);
    const id = String(this.requests.length);
    this.results.set(id, await this.work(request.workspace.location, request));
    return { adapterId: "fake", id };
  }
  async status(ref: TaskRef): Promise<TaskStatus> {
    return { state: "exited", result: this.results.get(ref.id)! };
  }
  async cancel() {}
  async exec(ws: WorkspaceRef, command: string[]): Promise<ExecResult> {
    const started = Date.now();
    const [bin, ...args] = command;
    return run(bin!, args, { cwd: ws.location }).then(
      (r) => ({ exitCode: 0, stdout: r.stdout, stderr: r.stderr, durationMs: Date.now() - started }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({ exitCode: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", durationMs: Date.now() - started }),
    );
  }
}

const STEPS: StepSpec[] = [
  { id: "implement", kind: "agent", role: "implementer", contractRef: "/roles/implementer.md", produces: [], on: { done: "verify", failed: "escalate" } },
  { id: "verify", kind: "check", run: [["test", "-f", "made-{key}.txt"], ["grep", "-q", "patched", "a.txt"]], on: { done: "review", failed: "implement" } },
  { id: "review", kind: "agent", role: "reviewer", contractRef: "/roles/reviewer.md", produces: [], readOnly: true, on: { done: "lint", failed: "implement" } },
  { id: "lint", kind: "check", run: [["test", "-f", "a.txt"]], on: { done: "gate" } },
  { id: "gate", kind: "human", gate: { summary: "merge" }, acceptance: { observer: "sign-off", candidateRef: "branch", verdicts: [] }, on: { done: "ship" } },
  { id: "ship", kind: "check", run: [["false"]], irreversible: true, on: { done: "node-done" } },
];

async function repo(): Promise<{ root: string; dir: string; head: string; brief: string }> {
  const root = await mkdtemp(join(tmpdir(), "percheron-replay-"));
  const dir = join(root, "repo");
  await run("git", ["init", "-q", "-b", "main", dir]);
  await run("git", ["config", "user.email", "t@example.invalid"], { cwd: dir });
  await run("git", ["config", "user.name", "t"], { cwd: dir });
  await writeFile(join(dir, "a.txt"), "first\n");
  await run("git", ["add", "."], { cwd: dir });
  await run("git", ["commit", "-q", "-m", "one"], { cwd: dir });
  const head = (await run("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  // The base moves on after the case: a replay must not start from here.
  await writeFile(join(dir, "later.txt"), "later\n");
  await run("git", ["add", "."], { cwd: dir });
  await run("git", ["commit", "-q", "-m", "two"], { cwd: dir });
  const brief = join(root, "brief.md");
  await writeFile(brief, "the brief\n");
  return { root, dir, head, brief };
}

const PATCH = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-first\n+patched\n";

function caseAt(r: { head: string; brief: string }, over: Partial<DispatchCase> = {}): DispatchCase {
  return {
    caseVersion: CASE_VERSION,
    engagement: "e",
    node: "n1",
    step: "implement",
    run: "run-1",
    at: "2026-12-14T00:00:00.000Z",
    role: "implementer",
    model: "sonnet",
    readOnly: false,
    produces: [],
    limits: { usd: 2, maxTurns: 40 },
    contract: { ref: "/roles/implementer.md", sha256: sha("the contract then\n"), content: "the contract then\n" },
    context: { title: "Node one", briefs: [{ ref: r.brief, sha256: sha("the brief\n") }], facts: { feedback: "round one failed on X" } },
    workspace: { branch: "impl/n1", base: "main", head: r.head, dirty: true, patch: PATCH, untracked: [] },
    ...over,
  };
}

const done: TaskResult = { exit: "done", artifacts: [], spend: { usd: 0.4 } };

test("checksAfter: checks up to the gate, through a read-only step, and never the irreversible one", () => {
  const got = checksAfter(STEPS, "implement");
  assert.deepEqual(got.checks.map((s) => s.id), ["verify", "lint"]);
  assert.equal(got.stoppedAt, "the gate gate");
  const two: StepSpec[] = [
    { id: "a", kind: "agent", role: "r", contractRef: "c", produces: [], on: { done: "c1" } },
    { id: "c1", kind: "check", run: [["true"]], on: { done: "b" } },
    { id: "b", kind: "agent", role: "r", contractRef: "c", produces: [], on: { done: "c2" } },
    { id: "c2", kind: "check", run: [["true"]], on: { done: "c3" } },
    { id: "c3", kind: "check", run: [["true"]], irreversible: true, on: { done: "node-done" } },
  ];
  assert.deepEqual(checksAfter(two, "a").checks.map((s) => s.id), ["c1"]);
  assert.match(checksAfter(two, "a").stoppedAt, /b, which writes/);
  assert.deepEqual(checksAfter(two, "b").checks.map((s) => s.id), ["c2"]);
  assert.match(checksAfter(two, "b").stoppedAt, /irreversible/);
});

test("replay: the workspace is put back, the agent gets what the original got, and passing checks are a pass", async () => {
  const r = await repo();
  try {
    let met: { a: string; later: boolean; contract: string } | undefined;
    const adapter = new WorktreeAdapter(r.dir, async (dir, request) => {
      met = { a: await readFile(join(dir, "a.txt"), "utf8"), later: await exists(join(dir, "later.txt")), contract: await readFile(request.contractRef, "utf8") };
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return done;
    });
    const report = await replayCase(adapter, STEPS, caseAt(r), { id: "t1", dir: join(r.root, "replays", "t1"), pollMs: 1 });
    assert.deepEqual(met, { a: "patched\n", later: false, contract: "the contract then\n" });
    const req = adapter.requests[0]!;
    assert.equal(req.context.key, "n1");
    assert.equal(req.model, "sonnet");
    assert.deepEqual(req.context.facts, { feedback: "round one failed on X" });
    assert.deepEqual(req.context.briefRefs, [r.brief]);
    assert.deepEqual(req.limits, { usd: 2, maxTurns: 40 });
    assert.equal(report.passed, true);
    assert.deepEqual(report.checks.map((c) => [c.step, c.command, c.exitCode]), [["verify", "test -f made-n1.txt", 0], ["verify", "grep -q patched a.txt", 0], ["lint", "test -f a.txt", 0]]);
    assert.deepEqual(report.drift, []);
    assert.equal(report.contract.changed, false);
    assert.equal(report.model.changed, false);
    assert.equal(report.agent.usd, 0.4);
    assert.deepEqual(report.workspace.files, ["a.txt", "made-n1.txt"]);
    assert.equal(report.workspace.kept, false);
    assert.deepEqual(adapter.released, ["replay-n1-t1"]);
    assert.match(replayLine(report), /^n1\/implement: passed: 3 check command\(s\) passed/);
    // The node's own branch was never touched.
    await assert.rejects(run("git", ["rev-parse", "--verify", "impl/n1"], { cwd: r.dir }));
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("replay: another contract and model are said to differ; a failing check is a failure and the workspace stays", async () => {
  const r = await repo();
  try {
    const contract = join(r.root, "new-contract.md");
    await writeFile(contract, "the contract now\n");
    const adapter = new WorktreeAdapter(r.dir, async () => done); // makes nothing: the first check fails
    const dir = join(r.root, "replays", "t2");
    const report = await replayCase(adapter, STEPS, caseAt(r), { id: "t2", dir, contract, model: "haiku", pollMs: 1 });
    assert.equal(adapter.requests[0]!.contractRef, contract);
    assert.equal(adapter.requests[0]!.model, "haiku");
    assert.equal(report.passed, false);
    assert.match(report.why, /test -f made-n1\.txt exited 1 at step verify/);
    assert.equal(report.contract.changed, true);
    assert.deepEqual(report.model, { used: "haiku", recorded: "sonnet", changed: true });
    assert.equal(report.checks.length, 1);
    assert.deepEqual(report.notRun, ["lint: verify failed first"]);
    assert.equal(report.workspace.kept, true);
    assert.ok(await exists(report.workspace.location!));
    assert.match(await readFile(join(dir, "check-verify.txt"), "utf8"), /^\$ test -f made-n1\.txt\nexit 1/);
    assert.deepEqual(adapter.released, []);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("replay: what cannot be put back is named", async () => {
  const r = await repo();
  try {
    await writeFile(r.brief, "the brief, edited since\n");
    const adapter = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return done;
    });
    const c = caseAt(r, { workspace: { head: r.head, dirty: true, patchBytes: 2_000_000, untracked: ["notes.md", "tmp/x"] } });
    c.context.briefs.push({ ref: "missing.md", sha256: sha("x") });
    const report = await replayCase(adapter, STEPS, c, { id: "t3", dir: join(r.root, "replays", "t3"), pollMs: 1 });
    assert.equal(report.drift.length, 4);
    assert.match(report.drift[0]!, /2000000 bytes of uncommitted changes/);
    assert.match(report.drift[1]!, /2 untracked file\(s\).*notes\.md, tmp\/x/);
    assert.match(report.drift[2]!, /brief\.md has changed since/);
    assert.match(report.drift[3]!, /missing\.md cannot be read now/);
    // Without the patch the second check command fails: the drift is why.
    assert.equal(report.passed, false);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("replay: an agent that does not exit done fails without a check being run; a read-only step has no verdict", async () => {
  const r = await repo();
  try {
    const failing = new WorktreeAdapter(r.dir, async () => ({ exit: "failed", artifacts: [], spend: {}, violations: ["max-turns"] }));
    const failed = await replayCase(failing, STEPS, caseAt(r), { id: "t4", dir: join(r.root, "replays", "t4"), pollMs: 1 });
    assert.equal(failed.passed, false);
    assert.match(failed.why, /exited failed \(max-turns\)/);
    assert.deepEqual(failed.checks, []);
    assert.equal(failed.notRun.length, 2);

    const reading = new WorktreeAdapter(r.dir, async () => done);
    const read = await replayCase(reading, STEPS, caseAt(r, { step: "review", role: "reviewer", readOnly: true }), { id: "t5", dir: join(r.root, "replays", "t5"), pollMs: 1 });
    assert.equal(read.passed, null);
    assert.equal(reading.requests[0]!.readOnly, true);
    assert.match(replayLine(read), /no verdict: the step is read-only/);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("replay: a commit that is gone, a step that is gone and a patch that does not apply are refused, and nothing is left behind", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, async () => done);
    const at = (id: string) => ({ id, dir: join(r.root, "replays", id), pollMs: 1 });
    await assert.rejects(replayCase(adapter, STEPS, caseAt(r, { workspace: { head: "0".repeat(40), dirty: false, untracked: [] } }), at("t6")), /no workspace could be cut at 000000000000/);
    await assert.rejects(replayCase(adapter, STEPS, caseAt(r, { step: "gone" }), at("t7")), /no step "gone"/);
    const bad = PATCH.replace("-first", "-something else");
    await assert.rejects(replayCase(adapter, STEPS, caseAt(r, { workspace: { head: r.head, dirty: true, patch: bad, untracked: [] } }), at("t8")), /uncommitted changes do not apply/);
    assert.deepEqual(adapter.released, ["replay-n1-t8"]);
    assert.equal(adapter.requests.length, 0);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("filedCases: every case the ledger names, and which belong to a node that escalated afterwards", () => {
  const task = { adapterId: "fake", id: "1" };
  const events: LedgerEventRecord[] = [
    { at: "t1", event: { kind: "dispatched", nodeKey: "a", stepId: "implement", task, round: 0, generation: 0, role: "implementer", case: { ref: "/e/a/case-0.json", sha256: "s0" } } },
    { at: "t2", event: { kind: "dispatched", nodeKey: "b", stepId: "implement", task, case: { ref: "/e/b/case-0.json", sha256: "s1" } } },
    { at: "t3", event: { kind: "dispatched", nodeKey: "b", stepId: "review", task } },
    { at: "t4", event: { kind: "escalated", nodeKey: "a", summary: "rounds" } },
    { at: "t5", event: { kind: "dispatched", nodeKey: "a", stepId: "implement", task, round: 1, case: { ref: "/e/a/case-1.json", sha256: "s2" } } },
  ];
  const got = filedCases(events);
  assert.deepEqual(got.map((c) => [c.ref, c.escalatedLater]), [["/e/a/case-0.json", true], ["/e/b/case-0.json", false], ["/e/a/case-1.json", false]]);
  assert.equal(got[0]!.role, "implementer");
});
