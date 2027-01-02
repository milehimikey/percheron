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
import { bindingsNamed, checksAfter, comparisonRows, MAX_SEED, replayCase, replayCompare, replayLine, ReplayRunError, seeded, shuffled } from "./replay.js";
import type { ReplayBinding } from "./replay.js";
import type { StepSpec } from "./spec.js";

const run = promisify(execFile);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };
const exists = (p: string) => access(p).then(() => true, () => false);

/** Worktrees of one real repository; a task is a function run in its workspace. */
class WorktreeAdapter implements Adapter {
  requests: TaskRequest[] = [];
  released: string[] = [];
  provisioned: Array<{ key: string; branch?: string; base?: string }> = [];
  cancelled: string[] = [];
  guarantees: AdapterGuarantees = HARNESS;
  constructor(private readonly repo: string, private readonly work: (dir: string, request: TaskRequest) => Promise<TaskResult>, private readonly detached = true) {}
  private results = new Map<string, TaskResult>();
  info() {
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const], guarantees: this.guarantees, ...(this.detached ? { detachedWorkspaces: true } : {}) };
  }
  async provisionWorkspace(nodeKey: string, opts?: { branch?: string; base?: string }): Promise<WorkspaceRef> {
    this.provisioned.push({ key: nodeKey, ...opts });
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
  async cancel(ref: TaskRef) {
    this.cancelled.push(ref.id);
  }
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
    // The step's own second command is named, and then the step after it.
    assert.deepEqual(report.notRun, ["verify: `grep -q patched a.txt` was not run: `test -f made-n1.txt` failed first", "lint: verify failed first"]);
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

test("bindingsNamed: models on the role's adapter, bindings that name their adapter, and the case as recorded when none is named", () => {
  assert.deepEqual(bindingsNamed([], []), [{ name: "as recorded" }]);
  assert.deepEqual(bindingsNamed(["opus"], []), [{ name: "opus", model: "opus" }]);
  assert.deepEqual(bindingsNamed(["sonnet, opus", "haiku"], []).map((b) => b.model), ["sonnet", "opus", "haiku"]);
  // The adapter ends at the first slash: the rest is the model in that adapter's own words.
  assert.deepEqual(bindingsNamed(["sonnet"], ["ollama/qwen3-coder:30b", "router/meta/llama-4", "ollama"]), [
    { name: "sonnet", model: "sonnet" },
    { name: "ollama/qwen3-coder:30b", adapter: "ollama", model: "qwen3-coder:30b" },
    { name: "router/meta/llama-4", adapter: "router", model: "meta/llama-4" },
    { name: "ollama", adapter: "ollama" },
  ]);
  assert.throws(() => bindingsNamed(["sonnet,sonnet"], []), /"sonnet" is named twice; to run a binding more than once use --repeat/);
  assert.throws(() => bindingsNamed(["sonnet,"], []), /names no model/);
  assert.throws(() => bindingsNamed([], ["ollama/"]), /<adapter> or <adapter>\/<model>/);
  assert.throws(() => bindingsNamed([], ["/qwen"]), /<adapter> or <adapter>\/<model>/);
});

test("shuffled: the same seed gives the same order, and every item is still there", () => {
  const items = ["a", "b", "c", "d", "e", "f"];
  const one = shuffled(items, seeded(7));
  assert.deepEqual(one, shuffled(items, seeded(7)));
  assert.deepEqual([...one].sort(), items);
  assert.deepEqual(items, ["a", "b", "c", "d", "e", "f"]);
  const orders = new Set(Array.from({ length: 20 }, (_, seed) => shuffled(items, seeded(seed)).join("")));
  assert.ok(orders.size > 10, "different seeds give different orders");
});

/** sonnet does the work and says what it cost; haiku does not do it and reports nothing. */
const byModel = async (dir: string, request: TaskRequest): Promise<TaskResult> => {
  if (request.model === "sonnet") {
    await writeFile(join(dir, "made-n1.txt"), "work\n");
    return { exit: "done", artifacts: [], spend: { usd: 0.4, wallClockMs: 61_400 }, turns: 12 };
  }
  return { exit: "done", artifacts: [], spend: { wallClockMs: 9_000 } };
};
const BOTH: ReplayBinding[] = [{ name: "sonnet", model: "sonnet" }, { name: "haiku", model: "haiku" }];

test("compare: each case under each binding, each repeat, in its own workspace and branch, in an order the seed gives and the result keeps", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const compare = (stamp: string) =>
      replayCompare(STEPS, [{ c: caseAt(r), file: "/cases/n1.json", sha256: "abc" }], BOTH, () => ({ id: "fake", adapter }), {
        stamp, dirFor: (c, id) => join(r.root, "replays", `${c.node}-${c.step}-${id}`), repeat: 2, seed: 11, pollMs: 1,
      });
    const { comparison, reports } = await compare("s1");
    const rand = seeded(11);
    const expected = [shuffled([0, 1], rand), shuffled([0, 1], rand)].map((o) => o.map((j) => BOTH[j]!.name));
    const [only] = comparison.cases;
    assert.deepEqual(only!.order, expected);
    assert.deepEqual(only!.rows.map((row) => [row.binding, row.repeat]), [...expected[0]!.map((b) => [b, 1]), ...expected[1]!.map((b) => [b, 2])]);
    assert.deepEqual(adapter.requests.map((q) => q.model), expected.flat());
    assert.deepEqual([comparison.seed, comparison.repeat, comparison.bindings], [11, 2, BOTH]);
    assert.deepEqual(only!.case, { file: "/cases/n1.json", sha256: "abc", engagement: "e", node: "n1", step: "implement", run: "run-1" });

    // Four runs, four workspaces, four branches, four task keys, each cut at the case's commit.
    assert.equal(new Set(adapter.provisioned.map((p) => p.key)).size, 4);
    assert.deepEqual([...new Set(adapter.provisioned.map((p) => p.branch))].sort(), ["replay/n1-s1-b1-sonnet-r1", "replay/n1-s1-b1-sonnet-r2", "replay/n1-s1-b2-haiku-r1", "replay/n1-s1-b2-haiku-r2"]);
    assert.ok(adapter.provisioned.every((p) => p.base === r.head));
    assert.equal(new Set(adapter.requests.map((q) => q.idempotencyKey)).size, 4);
    for (const p of adapter.provisioned) await run("git", ["rev-parse", "--verify", p.branch!], { cwd: r.dir });

    const sonnet = only!.rows.find((row) => row.binding === "sonnet" && row.repeat === 2)!;
    assert.deepEqual({ ...sonnet, report: undefined }, { binding: "sonnet", adapter: "fake", model: "sonnet", repeat: 2, passed: true, usd: 0.4, turns: 12, seconds: 61, why: "3 check command(s) passed, up to the gate gate", report: undefined });
    const haiku = only!.rows.find((row) => row.binding === "haiku" && row.repeat === 1)!;
    // Not reported is null, never zero.
    assert.deepEqual([haiku.passed, haiku.usd, haiku.turns, haiku.seconds, haiku.failed], [false, null, null, 9, "verify: test -f made-n1.txt"]);

    // Each run left its own report, which says what it ran under.
    assert.equal(reports.length, 4);
    const filed = JSON.parse(await readFile(sonnet.report!, "utf8"));
    assert.deepEqual([filed.binding, filed.repeat, filed.agent.turns, filed.agent.seconds, filed.model.used], [{ name: "sonnet", adapter: "fake" }, 2, 12, 61, "sonnet"]);
    assert.equal(sonnet.report, join(r.root, "replays", "n1-implement-s1-b1-sonnet-r2", "report.json"));

    // The same seed, cases and bindings: the same order.
    assert.deepEqual((await compare("s2")).comparison.cases[0]!.order, expected);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("compare: the table says passed or not, spend, turns, seconds and the first failing check, and says so when a figure was not reported", () => {
  const rows = comparisonRows(
    [
      { binding: "sonnet", adapter: "a", model: "sonnet", repeat: 1, passed: true, usd: 0.4, turns: 12, seconds: 61, why: "3 check command(s) passed" },
      { binding: "ollama/qwen", adapter: "ollama", model: "qwen", repeat: 1, passed: false, usd: null, turns: null, seconds: 9, failed: "verify: npm test", why: "npm test exited 1 at step verify" },
      { binding: "haiku", adapter: "a", model: "haiku", repeat: 1, passed: false, usd: 0, turns: 40, seconds: 300, failed: "the agent exited failed (max-turns)", why: "the agent exited failed (max-turns)" },
      { binding: "opus", adapter: "a", model: "opus", repeat: 1, passed: null, usd: 1.25, turns: 3, seconds: 20, why: "the step is read-only" },
      { binding: "gone", adapter: "a", repeat: 1, passed: null, usd: null, turns: null, seconds: null, why: "replay: no workspace could be cut", refused: true },
    ],
    1,
  );
  assert.deepEqual(rows, [
    { binding: "sonnet", passed: "passed", spend: "$0.40", turns: "12", seconds: "61", "first failure": "" },
    { binding: "ollama/qwen", passed: "FAILED", spend: "not reported", turns: "not reported", seconds: "9", "first failure": "verify: npm test" },
    // A reported zero is a zero.
    { binding: "haiku", passed: "FAILED", spend: "$0.00", turns: "40", seconds: "300", "first failure": "the agent exited failed (max-turns)" },
    { binding: "opus", passed: "no verdict", spend: "$1.25", turns: "3", seconds: "20", "first failure": "" },
    { binding: "gone", passed: "not run", spend: "", turns: "", seconds: "", "first failure": "replay: no workspace could be cut" },
  ]);
  // With repeats, each row says which run it is.
  assert.deepEqual(Object.keys(comparisonRows([{ binding: "s", adapter: "a", repeat: 2, passed: true, usd: 1, turns: 1, seconds: 1, why: "" }], 3)[0]!), ["binding", "run", "passed", "spend", "turns", "seconds", "first failure"]);
});

test("compare: a binding names its adapter; with no model named the adapter's own default is used, not the case's", async () => {
  const r = await repo();
  try {
    const roles = new WorktreeAdapter(r.dir, byModel);
    const other = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return { exit: "done", artifacts: [], spend: {} };
    });
    const bindings = bindingsNamed(["sonnet"], ["other", "other/qwen3:8b"]);
    const { comparison } = await replayCompare(STEPS, [{ c: caseAt(r) }], bindings, (b) => (b.adapter ? { id: b.adapter, adapter: other } : { id: "fake", adapter: roles }), {
      stamp: "s3", dirFor: (c, id) => join(r.root, "replays", id), seed: 1, pollMs: 1,
    });
    assert.deepEqual(roles.requests.map((q) => q.model), ["sonnet"]);
    assert.deepEqual(other.requests.map((q) => q.model).sort(), ["qwen3:8b", undefined]);
    const rows = comparison.cases[0]!.rows;
    assert.deepEqual(rows.map((row) => [row.binding, row.adapter, row.model, row.passed]).sort(), [["other", "other", undefined, true], ["other/qwen3:8b", "other", "qwen3:8b", true], ["sonnet", "fake", "sonnet", true]]);
    assert.deepEqual(rows.find((row) => row.binding === "other")!.usd, null);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("compare: an adapter that does not declare detached workspaces is refused before anything runs or is spent", async () => {
  const r = await repo();
  try {
    const can = new WorktreeAdapter(r.dir, byModel);
    const cannot = new WorktreeAdapter(r.dir, byModel, false);
    const at = { stamp: "s4", dirFor: (_c: DispatchCase, id: string) => join(r.root, "replays", id), seed: 1, pollMs: 1 };
    await assert.rejects(
      replayCompare(STEPS, [{ c: caseAt(r) }], bindingsNamed(["sonnet"], ["sandbox/sonnet"]), (b) => (b.adapter ? { id: "sandbox", adapter: cannot } : { id: "fake", adapter: can }), at),
      /the binding "sandbox\/sonnet" cannot be replayed: the sandbox adapter does not declare `detachedWorkspaces`/,
    );
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], bindingsNamed([], []), () => ({ id: "t3", adapter: cannot }), at), /the role "implementer" cannot be replayed: the t3 adapter/);
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, () => ({ id: "fake", adapter: can }), { ...at, repeat: 0 }), /--repeat takes a whole number/);
    assert.equal(can.requests.length + cannot.requests.length, 0);
    assert.equal(can.provisioned.length + cannot.provisioned.length, 0);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("compare: a replay refused under way is a row that says why, and the others still run; a single plain replay throws as before", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const gone = caseAt(r, { node: "n2", workspace: { head: "0".repeat(40), dirty: false, untracked: [] } });
    const at = (stamp: string) => ({ stamp, dirFor: (c: DispatchCase, id: string) => join(r.root, "replays", `${c.node}-${id}`), seed: 3, pollMs: 1 });
    const { comparison, reports } = await replayCompare(STEPS, [{ c: gone }, { c: caseAt(r) }], BOTH, () => ({ id: "fake", adapter }), at("s5"));
    const [first, second] = comparison.cases;
    assert.deepEqual(first!.rows.map((row) => [row.refused, row.passed, row.usd, row.seconds, row.report]), [[true, null, null, null, undefined], [true, null, null, null, undefined]]);
    assert.match(first!.rows[0]!.why, /no workspace could be cut at 000000000000/);
    assert.deepEqual(second!.rows.map((row) => [row.binding, row.passed]).sort(), [["haiku", false], ["sonnet", true]]);
    assert.equal(reports.length, 2);
    // Several cases: each run's id says which case it is.
    assert.ok(adapter.provisioned.some((p) => p.branch === "replay/n1-s5-2-b1-sonnet"));

    await assert.rejects(replayCompare(STEPS, [{ c: gone }], [{ name: "as recorded" }], () => ({ id: "fake", adapter }), at("s6")), /no workspace could be cut/);
    // One binding, once: the run is named as it always was.
    const plain = await replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "as recorded" }], () => ({ id: "fake", adapter }), at("s7"));
    assert.equal(plain.reports[0]!.workspace.branch, "replay/n1-s7");
    assert.deepEqual(plain.comparison.cases[0]!.order, [["as recorded"]]);
    assert.equal(plain.reports[0]!.model.used, "sonnet");
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: the worst case is said first; a run that could pass the ceiling is not started, nor any after it", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const log: string[] = [];
    // Each run may spend up to $2 (the case's limit) and sonnet reports $0.40.
    const { comparison, reports } = await replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "sonnet", model: "sonnet" }], () => ({ id: "fake", adapter }), {
      stamp: "c1", dirFor: (_c, id) => join(r.root, "replays", id), repeat: 4, seed: 1, maxUsd: 2.5, pollMs: 1, log: (l) => log.push(l),
    });
    assert.match(log[0]!, /^worst case \$8\.00: 4 run\(s\), each up to its case's task limit; ceiling \$2\.50$/);
    const rows = comparison.cases[0]!.rows;
    // 0 + 2 fits, 0.40 + 2 fits, 0.80 + 2 does not.
    assert.deepEqual(rows.map((row) => [row.repeat, row.passed, row.usd, row.stopped, row.refused]), [[1, true, 0.4, undefined, undefined], [2, true, 0.4, undefined, undefined], [3, null, null, true, undefined], [4, null, null, true, undefined]]);
    assert.match(rows[2]!.why, /^the ceiling of \$2\.50 stopped it: \$0\.80 is counted so far and this run may spend up to \$2\.00$/);
    assert.equal(rows[3]!.why, rows[2]!.why);
    assert.equal(adapter.requests.length, 2);
    assert.equal(adapter.provisioned.length, 2);
    assert.equal(reports.length, 2);
    const { countedUsd, ...rest } = comparison.ceiling!;
    assert.ok(Math.abs(countedUsd - 0.8) < 1e-9);
    assert.deepEqual(rest, { maxUsd: 2.5, worstCaseUsd: 8, unreported: [], notStarted: 2 });
    assert.deepEqual(comparisonRows(rows, 4)[3], { binding: "sonnet", run: "4", passed: "not run", spend: "", turns: "", seconds: "", "first failure": rows[2]!.why });
    assert.ok(log.some((l) => /\[sonnet #3\] n1\/implement: not run: the ceiling of \$2\.50 stopped it.*no run after it is started/.test(l)));
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: a run that reports no spend is counted at its task limit, and the binding is named as one the ceiling cannot be kept for", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const log: string[] = [];
    // haiku reports nothing: each run counts as the $2 it was allowed.
    const { comparison } = await replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "haiku", model: "haiku" }], () => ({ id: "fake", adapter }), {
      stamp: "c2", dirFor: (_c, id) => join(r.root, "replays", id), repeat: 3, seed: 1, maxUsd: 5, pollMs: 1, log: (l) => log.push(l),
    });
    assert.deepEqual(comparison.cases[0]!.rows.map((row) => [row.usd, row.stopped]), [[null, undefined], [null, undefined], [null, true]]);
    assert.deepEqual(comparison.ceiling, { maxUsd: 5, worstCaseUsd: 6, countedUsd: 4, unreported: ["haiku"], notStarted: 1 });
    assert.equal(adapter.requests.length, 2);
    const said = log.filter((l) => /reported no spend, so the ceiling cannot be kept for this binding: each such run is counted at its task limit \(\$2\.00 here\)/.test(l));
    assert.equal(said.length, 1, "said once per binding");
    assert.match(said[0]!, /^\[haiku #1\] the fake adapter reported no spend/);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: a first run that alone could pass it, and a case with no dollar limit, are refused before anything starts", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const log: string[] = [];
    const at = (maxUsd: number) => ({ stamp: "c3", dirFor: (_c: DispatchCase, id: string) => join(r.root, "replays", id), seed: 1, maxUsd, pollMs: 1, log: (l: string) => log.push(l) });
    const on = () => ({ id: "fake", adapter });
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, on, at(1.5)), /the first run \(n1\/implement\) may spend up to its task limit of \$2\.00, which is over the ceiling of \$1\.50; nothing was started/);
    // The worst case was still said before the refusal.
    assert.match(log[0]!, /^worst case \$4\.00: 2 run\(s\)/);
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r, { limits: { maxTurns: 40 } }) }], BOTH, on, at(50)), /has no dollar limit of its own.*a ceiling of \$50\.00 cannot be kept/);
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, on, at(0)), /--max-usd takes a number of dollars above zero/);
    // One plain replay is held to the ceiling too.
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "as recorded" }], on, at(1)), /over the ceiling of \$1\.00/);
    assert.equal(adapter.requests.length + adapter.provisioned.length, 0);

    // Without a ceiling a comparison still says the worst case, and that none is set.
    log.length = 0;
    await replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, on, { stamp: "c4", dirFor: (_c, id) => join(r.root, "replays", id), seed: 1, pollMs: 1, log: (l) => log.push(l) });
    assert.match(log[0]!, /^worst case \$4\.00: 2 run\(s\), each up to its case's task limit; no ceiling set \(--max-usd\)$/);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

const KEYS_ON_MAIN = ["at", "case", "checks", "contract", "drift", "model", "notRun", "passed", "replay", "why", "workspace"];
const at = (r: { root: string }, stamp: string, more: Partial<Parameters<typeof replayCompare>[4]> = {}) => ({ stamp, dirFor: (_c: DispatchCase, id: string) => join(r.root, "replays", id), seed: 1, pollMs: 1, ...more });

test("a plain replay's report, returned and filed, has the keys it had before comparisons, and no others", async () => {
  const r = await repo();
  try {
    // The adapter reports turns and a duration: neither may leak into the plain report.
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const { reports } = await replayCompare(STEPS, [{ c: caseAt(r), file: "/cases/n1.json", sha256: "abc" }], [{ name: "as recorded" }], () => ({ id: "fake", adapter }), at(r, "k1"));
    const filed = JSON.parse(await readFile(join(r.root, "replays", "k1", "report.json"), "utf8"));
    for (const report of [reports[0]!, filed]) {
      assert.deepEqual(Object.keys(report).sort(), [...KEYS_ON_MAIN, "agent"].sort());
      assert.deepEqual(Object.keys(report.agent).sort(), ["exit", "usd"]);
      assert.deepEqual(report.agent, { exit: "done", usd: 0.4 });
    }
    assert.deepEqual(Object.keys(await replayCase(adapter, STEPS, caseAt(r), { id: "k2", dir: join(r.root, "replays", "k2"), pollMs: 1 })).sort(), [...KEYS_ON_MAIN, "agent"].sort());
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: a reported spend that is not a number of dollars is read as not reported and counted at the task limit", async () => {
  const r = await repo();
  try {
    const given: unknown[] = [Number.NaN, -10, Number.POSITIVE_INFINITY, "3"];
    const adapter = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return { exit: "done", artifacts: [], spend: { usd: given[adapter.requests.length - 1] as number } };
    });
    const log: string[] = [];
    const { comparison, reports } = await replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "odd", model: "odd" }], () => ({ id: "fake", adapter }), at(r, "n1", { repeat: 6, maxUsd: 9, log: (l) => log.push(l) }));
    const rows = comparison.cases[0]!.rows;
    // Four runs at $2 each is $8; a fifth could reach $10.
    assert.deepEqual(rows.map((row) => [row.usd, row.stopped]), [[null, undefined], [null, undefined], [null, undefined], [null, undefined], [null, true], [null, true]]);
    assert.deepEqual(comparison.ceiling, { maxUsd: 9, worstCaseUsd: 12, countedUsd: 8, unreported: ["odd"], notStarted: 2 });
    assert.equal(adapter.requests.length, 4);
    assert.ok(reports.every((report) => !("usd" in report.agent)));
    assert.deepEqual(comparisonRows(rows, 6).slice(0, 4).map((row) => row["spend"]), ["not reported", "not reported", "not reported", "not reported"]);
    assert.ok(!JSON.stringify(comparison).includes("NaN") && !log.some((l) => l.includes("$NaN") || l.includes("$-")));
    assert.ok(log.some((l) => /gave its spend as NaN, which is not a number of dollars: it is read as not reported/.test(l)));
    assert.ok(log.some((l) => /gave its spend as -10,/.test(l)));
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: spend past it is said in plain words, and nothing more is started", async () => {
  const r = await repo();
  try {
    // The limit is $2 and every run reports $3: the adapter's hold on the limit failed.
    const adapter = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return { exit: "done", artifacts: [], spend: { usd: 3 } };
    });
    const log: string[] = [];
    const { comparison } = await replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "over", model: "over" }], () => ({ id: "fake", adapter }), at(r, "o1", { repeat: 4, maxUsd: 5, log: (l) => log.push(l) }));
    const rows = comparison.cases[0]!.rows;
    // 0 + 2 fits; 3 + 2 fits; then $6 is counted against $5.
    assert.deepEqual(rows.map((row) => [row.usd, row.stopped]), [[3, undefined], [3, undefined], [null, true], [null, true]]);
    assert.deepEqual(comparison.ceiling, { maxUsd: 5, worstCaseUsd: 8, countedUsd: 6, unreported: [], notStarted: 2, exceededByUsd: 1 });
    assert.match(rows[2]!.why, /^the ceiling of \$5\.00 was passed: \$6\.00 is counted, after a run that spent more than its task limit of \$2\.00$/);
    assert.ok(log.some((l) => /THE CEILING WAS PASSED: \$6\.00 is counted against a ceiling of \$5\.00\. This run spent more than its task limit of \$2\.00\. No further run is started/.test(l)));
    assert.equal(adapter.requests.length, 2);

    // Passed by the last run, with nothing left to stop: still said.
    const last = await replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "over", model: "over" }], () => ({ id: "fake", adapter }), at(r, "o2", { repeat: 2, maxUsd: 5 }));
    assert.deepEqual([last.comparison.ceiling!.exceededByUsd, last.comparison.ceiling!.notStarted], [1, 0]);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: a binding whose adapter does not stop a task at its dollar limit is refused before anything runs", async () => {
  const r = await repo();
  try {
    const held = new WorktreeAdapter(r.dir, byModel);
    const swept = new WorktreeAdapter(r.dir, byModel);
    swept.guarantees = { ...HARNESS, budgetUsd: "sweep" };
    const none = new WorktreeAdapter(r.dir, byModel);
    none.guarantees = { ...HARNESS, budgetUsd: "none" };
    const bindings = bindingsNamed(["sonnet"], ["loose/sonnet"]);
    const on = (loose: WorktreeAdapter) => (b: ReplayBinding) => (b.adapter ? { id: "loose", adapter: loose } : { id: "fake", adapter: held });
    await assert.rejects(
      replayCompare(STEPS, [{ c: caseAt(r) }], bindings, on(swept), at(r, "g1", { maxUsd: 50 })),
      /--max-usd cannot be kept for the binding "loose\/sonnet": the loose adapter checks a task's dollar limit only after the task has ended, and the ceiling rests on no run spending more than its task limit\. Nothing was started/,
    );
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], bindings, on(none), at(r, "g2", { maxUsd: 50 })), /the loose adapter does not keep a task's dollar limit at all/);
    assert.equal(held.requests.length + swept.requests.length + none.requests.length + held.provisioned.length, 0);
    // Without a ceiling the same binding runs: nothing rests on it.
    const free = await replayCompare(STEPS, [{ c: caseAt(r) }], bindings, on(swept), at(r, "g3"));
    assert.equal(free.comparison.cases[0]!.rows.length, 2);
    assert.equal(swept.requests.length, 1);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

/** An adapter that fails where it is told to, after its agent was dispatched. */
class Failing extends WorktreeAdapter {
  constructor(repoDir: string, private readonly where: "status" | "checks") {
    super(repoDir, byModel);
  }
  override async status(ref: TaskRef): Promise<TaskStatus> {
    if (this.where === "status") throw new Error("connection to the harness lost\n    at somewhere deep");
    return super.status(ref);
  }
  override async exec(ws: WorkspaceRef, command: string[]): Promise<ExecResult> {
    if (this.where === "checks" && command[0] === "test") throw new Error("the workspace went away");
    return super.exec(ws, command);
  }
}

test("a run that goes wrong after its agent was dispatched is errored, not unrun: the task is cancelled, the workspace kept, and it is counted at its task limit", async () => {
  const r = await repo();
  try {
    const bad = new Failing(r.dir, "status");
    const good = new WorktreeAdapter(r.dir, byModel);
    const log: string[] = [];
    const bindings = bindingsNamed(["sonnet"], ["bad/sonnet"]);
    const { comparison } = await replayCompare(STEPS, [{ c: caseAt(r) }], bindings, (b) => (b.adapter ? { id: "bad", adapter: bad } : { id: "fake", adapter: good }), at(r, "e1", { maxUsd: 50, log: (l) => log.push(l) }));
    const rows = comparison.cases[0]!.rows;
    const row = rows.find((x) => x.binding === "bad/sonnet")!;
    assert.deepEqual([row.errored, row.refused, row.stopped, row.passed, row.usd, row.why], [true, undefined, undefined, null, null, "connection to the harness lost"]);
    assert.ok(row.workspace && (await exists(row.workspace)), "the workspace is kept");
    assert.deepEqual(bad.released, []);
    assert.deepEqual(bad.cancelled, ["1"]);
    // $2 for the run whose spend is unknown, $0.40 for the one that said.
    assert.ok(Math.abs(comparison.ceiling!.countedUsd - 2.4) < 1e-9);
    assert.deepEqual(comparison.ceiling!.unreported, ["bad/sonnet"]);
    assert.deepEqual(comparisonRows([row], 1), [{ binding: "bad/sonnet", passed: "errored", spend: "not reported", turns: "not reported", seconds: "not reported", "first failure": "connection to the harness lost" }]);
    assert.ok(log.some((l) => /ERRORED after the agent was dispatched: connection to the harness lost \(the task was cancelled; workspace kept at /.test(l)));
    // The other binding still ran.
    assert.equal(rows.find((x) => x.binding === "sonnet")!.passed, true);

    // The agent had exited and said what it spent when a check could not be run: that figure is the one counted.
    const late = new Failing(r.dir, "checks");
    const after = await replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, () => ({ id: "late", adapter: late }), at(r, "e2", { maxUsd: 50 }));
    const sonnet = after.comparison.cases[0]!.rows.find((x) => x.binding === "sonnet")!;
    assert.deepEqual([sonnet.errored, sonnet.usd, sonnet.why], [true, 0.4, "the workspace went away"]);
    assert.deepEqual(late.cancelled, [], "an agent that has exited is not cancelled");
    assert.deepEqual(late.released, []);

    // A single plain replay throws, as it did, and leaves the same behind.
    const alone = new Failing(r.dir, "status");
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], [{ name: "as recorded" }], () => ({ id: "bad", adapter: alone }), at(r, "e3")), (err: Error) => err instanceof ReplayRunError && /connection to the harness lost \(the task was cancelled; the workspace is kept at /.test(err.message));
    assert.deepEqual([alone.cancelled, alone.released], [["1"], []]);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("a case's dollar limit is not trusted as written: zero bounds nothing under a ceiling, and what is not a number is refused in words", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const on = () => ({ id: "fake", adapter });
    const limited = (usd: unknown) => [{ c: caseAt(r, { limits: { usd, maxTurns: 40 } as DispatchCase["limits"] }) }];
    await assert.rejects(replayCompare(STEPS, limited(0), BOTH, on, at(r, "l1", { maxUsd: 8 })), /has a dollar limit of zero, which bounds nothing an agent could do; a ceiling of \$8\.00 needs a limit above zero on every case/);
    for (const [bad, shown] of [[null, "null"], ["5", '"5"'], [Number.NaN, "null"], [-1, "-1"]] as const) {
      const message = new RegExp(`the case of n1/implement gives its dollar limit as ${shown.replace(/[-"]/g, "\\$&")}, which is not a number of dollars`);
      await assert.rejects(replayCompare(STEPS, limited(bad), BOTH, on, at(r, "l2", { maxUsd: 8 })), message);
      await assert.rejects(replayCompare(STEPS, limited(bad), BOTH, on, at(r, "l3")), message);
    }
    await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r, { limits: null as unknown as DispatchCase["limits"] }) }], BOTH, on, at(r, "l4", { maxUsd: 8 })), /has no dollar limit of its own/);
    assert.equal(adapter.requests.length + adapter.provisioned.length, 0);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("ceiling: sums are exact, so three runs of ten cents fit under thirty", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return { exit: "done", artifacts: [], spend: { usd: 0.1 } };
    });
    const dime = [{ c: caseAt(r, { limits: { usd: 0.1, maxTurns: 40 } }) }];
    const { comparison } = await replayCompare(STEPS, dime, [{ name: "m", model: "m" }], () => ({ id: "fake", adapter }), at(r, "f1", { repeat: 3, maxUsd: 0.3 }));
    assert.deepEqual(comparison.cases[0]!.rows.map((row) => [row.passed, row.stopped]), [[true, undefined], [true, undefined], [true, undefined]]);
    assert.deepEqual(comparison.ceiling, { maxUsd: 0.3, worstCaseUsd: 0.3, countedUsd: 0.3, unreported: [], notStarted: 0 });
    // A fraction of a tenth of a cent rounds up: what is counted is never less than what was spent.
    const odd = new WorktreeAdapter(r.dir, async () => ({ exit: "done", artifacts: [], spend: { usd: 0.10001 } }));
    const up = await replayCompare(STEPS, dime, [{ name: "m", model: "m" }], () => ({ id: "fake", adapter: odd }), at(r, "f2", { repeat: 3, maxUsd: 0.3 }));
    assert.deepEqual([up.comparison.ceiling!.countedUsd, up.comparison.ceiling!.notStarted], [0.202, 1]);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("a seed two could be mistaken for is refused, and a model and an adapter of one name are told apart from a binding named twice", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, byModel);
    const on = () => ({ id: "fake", adapter });
    assert.equal(MAX_SEED, 2 ** 31 - 1);
    for (const seed of [2 ** 31, 2 ** 32, 2 ** 32 + 5, -1, 1.5]) await assert.rejects(replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, on, at(r, "s", { seed })), /--seed takes a whole number from 0 to 2147483647/);
    assert.equal(adapter.provisioned.length, 0);
    assert.throws(() => bindingsNamed(["a"], ["a"]), /"a" is named both as a model \(--model\) and as an adapter \(--binding\).*--binding a\/<model>/);
    assert.throws(() => bindingsNamed([], ["a/m", "a/m"]), /"a\/m" is named twice; to run a binding more than once use --repeat/);
    assert.throws(() => bindingsNamed(["m,m"], []), /"m" is named twice/);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

// ----- what the run of 2027-01-02 found -----

test("replay: a command that an earlier command of its step kept from running is named in notRun, with the one that failed", async () => {
  const r = await repo();
  try {
    // `./gradlew test` failed and `em coverage --strict` was not run, and the report did not say so.
    const steps: StepSpec[] = [
      STEPS[0]!,
      { id: "verify", kind: "check", run: [["test", "-f", "a.txt"], ["test", "-f", "made-{key}.txt"], ["echo", "coverage", "{key}", "{base}"], ["echo", "{signedBy}"]], on: { done: "lint", failed: "implement" } },
      { id: "lint", kind: "check", run: [["test", "-f", "a.txt"]], on: { done: "node-done" } },
    ];
    const adapter = new WorktreeAdapter(r.dir, async () => done); // makes nothing: the second command fails
    const one = await replayCase(adapter, steps, caseAt(r), { id: "n1", dir: join(r.root, "replays", "n1"), pollMs: 1 });
    assert.deepEqual(one.checks.map((c) => [c.command, c.exitCode]), [["test -f a.txt", 0], ["test -f made-n1.txt", 1]]);
    assert.deepEqual(one.notRun, [
      "verify: `echo coverage n1 main` was not run: `test -f made-n1.txt` failed first",
      "verify: `echo {signedBy}` was not run: `test -f made-n1.txt` failed first",
      "lint: verify failed first",
    ]);
    assert.deepEqual(Object.keys(one).sort(), [...KEYS_ON_MAIN, "agent"].sort(), "named in a list the report already had");

    // In a comparison the row carries the same lines, and the table says how many.
    const { comparison } = await replayCompare(steps, [{ c: caseAt(r) }], BOTH, () => ({ id: "fake", adapter }), at(r, "n2"));
    for (const row of comparison.cases[0]!.rows) {
      assert.equal(row.failed, "verify: test -f made-n1.txt");
      assert.deepEqual(row.notRun, one.notRun);
    }
    assert.equal(comparisonRows(comparison.cases[0]!.rows, 1)[0]!["first failure"], "verify: test -f made-n1.txt (3 not run after it)");
    // A run with nothing left unrun has no such key.
    const passing = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return done;
    });
    const ok = await replayCompare(STEPS, [{ c: caseAt(r) }], BOTH, () => ({ id: "fake", adapter: passing }), at(r, "n3"));
    assert.ok(ok.comparison.cases[0]!.rows.every((row) => row.passed === true && !("notRun" in row)));
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("replay: the agent is given the replay's branch and workspace wherever the recorded request named the node's, and drift says so", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return done;
    });
    const theirs = "/state/worktrees/n1";
    const recorded = {
      branch: "impl/n1",
      base: "main",
      lastValidateFailure: `${theirs}/src/A.kt:3: unresolved reference. Push impl/n1 (refs/heads/impl/n1) when it builds; ${theirs}-old and impl/n1-fix are other work, docs/impl/n1.md is a file.`,
      feedback: "round one failed on X",
    };
    const c = caseAt(r, { context: { title: "Node one, on impl/n1", briefs: [{ ref: r.brief, sha256: sha("the brief\n") }, { ref: `${theirs}/docs/note.md`, sha256: null }], facts: recorded } });
    c.workspace.location = theirs;
    const report = await replayCase(adapter, STEPS, c, { id: "b1", dir: join(r.root, "replays", "b1"), pollMs: 1, keep: true });
    const ours = report.workspace.location!;
    const req = adapter.requests[0]!;
    assert.equal(report.workspace.branch, "replay/n1-b1");
    assert.equal(req.workspace.location, ours);
    assert.deepEqual(req.context.facts, {
      branch: "replay/n1-b1",
      base: "main",
      // Names that only begin like the node's are other names, and are left.
      lastValidateFailure: `${ours}/src/A.kt:3: unresolved reference. Push replay/n1-b1 (refs/heads/replay/n1-b1) when it builds; ${theirs}-old and impl/n1-fix are other work, docs/impl/n1.md is a file.`,
      feedback: "round one failed on X",
    });
    assert.equal(req.context.title, "Node one, on replay/n1-b1");
    assert.deepEqual(req.context.briefRefs, [r.brief, `${ours}/docs/note.md`]);
    // Nothing the agent is handed names the node's branch or workspace as such.
    const handed = JSON.stringify({ ...req, workspace: undefined }).replaceAll(`${theirs}-old`, "").replaceAll("impl/n1-fix", "").replaceAll("docs/impl/n1.md", "");
    assert.ok(!handed.includes("impl/n1") && !handed.includes(theirs), handed);
    assert.deepEqual(report.drift, [
      "the title named the node's branch impl/n1: the replayed agent is given the replay's own in its place (replay/n1-b1)",
      "the fact `branch` named the node's branch impl/n1: the replayed agent is given the replay's own in its place (replay/n1-b1)",
      `the fact \`lastValidateFailure\` named the node's workspace ${theirs} and the node's branch impl/n1: the replayed agent is given the replay's own in its place (${ours}, replay/n1-b1)`,
      `the brief ${theirs}/docs/note.md named the node's workspace ${theirs}: the replayed agent is given the replay's own in its place (${ours})`,
      `the brief ${theirs}/docs/note.md cannot be read now`,
    ]);
    assert.match(replayLine(report), /5 thing\(s\) not as they were/);
    assert.deepEqual(Object.keys(report).sort(), [...KEYS_ON_MAIN, "agent"].sort(), "said in `drift`, which the report already had");
    // The case is a record and is not rewritten.
    assert.equal(c.context.facts["branch"], "impl/n1");
    // The node's own branch was never made or touched.
    await assert.rejects(run("git", ["rev-parse", "--verify", "impl/n1"], { cwd: r.dir }));
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});

test("replay: a case that did not record its workspace, a node that works on its base, and text the replay cannot rewrite", async () => {
  const r = await repo();
  try {
    const adapter = new WorktreeAdapter(r.dir, async (dir) => {
      await writeFile(join(dir, "made-n1.txt"), "work\n");
      return done;
    });
    // A case written before the location was recorded: the node's worktree is the one beside the replay's, under the node's key.
    const beside = join(r.root, "n1");
    const old = caseAt(r, { context: { briefs: [], facts: { branch: "impl/n1", lastValidateFailure: `${beside}/a.txt:1 is wrong` } } });
    const first = await replayCase(adapter, STEPS, old, { id: "o1", dir: join(r.root, "replays", "o1"), pollMs: 1, keep: true });
    assert.deepEqual(adapter.requests[0]!.context.facts, { branch: "replay/n1-o1", lastValidateFailure: `${first.workspace.location}/a.txt:1 is wrong` });

    // A node that works on its base: the `branch` fact is the replay's, and `main` elsewhere still means the base.
    const onBase = caseAt(r, { context: { briefs: [], facts: { branch: "main", base: "main", note: "merge main first" } }, workspace: { branch: "main", base: "main", head: r.head, dirty: true, patch: PATCH, untracked: [] } });
    const second = await replayCase(adapter, STEPS, onBase, { id: "o2", dir: join(r.root, "replays", "o2"), pollMs: 1 });
    assert.deepEqual(adapter.requests[1]!.context.facts, { branch: "replay/n1-o2", base: "main", note: "merge main first" });
    assert.deepEqual(second.drift, ["the fact `branch` named the node's branch main: the replayed agent is given the replay's own in its place (replay/n1-o2)"]);

    // A brief and a contract are files the agent reads: what they name is said, since it cannot be changed.
    await writeFile(r.brief, "work on impl/n1\n");
    const told = caseAt(r, { contract: { ref: "/roles/implementer.md", sha256: sha("push to impl/n1\n"), content: "push to impl/n1\n" }, context: { briefs: [{ ref: r.brief, sha256: sha("work on impl/n1\n") }], facts: {} } });
    const third = await replayCase(adapter, STEPS, told, { id: "o3", dir: join(r.root, "replays", "o3"), pollMs: 1 });
    assert.deepEqual(third.drift, [
      `the brief ${r.brief} names the node's branch impl/n1 in its text, which a replay does not rewrite: the replayed agent can read it there`,
      "the contract names the node's branch impl/n1 in its text, which a replay does not rewrite: the replayed agent can read it there",
    ]);
  } finally {
    await rm(r.root, { recursive: true, force: true });
  }
});
