/**
 * Cases: what is written down at a dispatch, against a real git repository,
 * and that the controller files one per dispatch, names it on the ledger with
 * its hash, and is never held up by one.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Adapter, AdapterGuarantees, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import type { Provider } from "../contracts/provider.js";
import { buildCase, serializeCase } from "./cases.js";
import type { DispatchCase } from "./cases.js";
import { Controller } from "./controller.js";
import type { EngagementSpec } from "./spec.js";

const run = promisify(execFile);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };

/** An adapter whose workspace is one real directory, and whose tasks exit as scripted. */
class RepoAdapter implements Adapter {
  requests: TaskRequest[] = [];
  filed: Array<{ nodeKey: string; name: string; content: string }> = [];
  refuseEvidence = false;
  constructor(private readonly dir: string, private readonly results: TaskResult[] = []) {}
  info() {
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const], guarantees: HARNESS };
  }
  async provisionWorkspace(nodeKey: string): Promise<WorkspaceRef> {
    return { id: nodeKey, kind: "worktree", location: this.dir };
  }
  async releaseWorkspace() {}
  async createTask(request: TaskRequest): Promise<TaskRef> {
    this.requests.push(request);
    return { adapterId: "fake", id: String(this.requests.length) };
  }
  async status(ref: TaskRef): Promise<TaskStatus> {
    const result = this.results[Number(ref.id) - 1];
    if (!result) throw new Error("unscripted task");
    return { state: "exited", result };
  }
  async cancel() {}
  async exec(_ws: WorkspaceRef, command: string[]) {
    try {
      const { stdout, stderr } = await run(command[0]!, command.slice(1), { cwd: this.dir, maxBuffer: 16 * 1024 * 1024 });
      return { exitCode: 0, stdout, stderr, durationMs: 0 };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { exitCode: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", durationMs: 0 };
    }
  }
  async recordEvidence(nodeKey: string, name: string, content: string) {
    if (this.refuseEvidence) throw new Error("disk full");
    this.filed.push({ nodeKey, name, content });
    return `/ev/${nodeKey}/${name}`;
  }
}

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "percheron-case-"));
  const git = (...args: string[]) => run("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: dir });
  await git("init", "-q", "-b", "main");
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs", "brief.md"), "the brief\n");
  await writeFile(join(dir, "code.txt"), "one\n");
  await writeFile(join(dir, "contract.md"), "You implement.\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  return { dir, head, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const request = (dir: string, over: Partial<TaskRequest> = {}): TaskRequest => ({
  idempotencyKey: "t/n1/implement/r0",
  role: "implementer",
  model: "sonnet",
  contractRef: join(dir, "contract.md"),
  context: { key: "n1", title: "Node one", briefRefs: ["docs/brief.md", "docs/missing.md"], facts: { lastValidateFailure: "T.one failed" } },
  workspace: { id: "n1", kind: "worktree", location: dir },
  produces: ["report"],
  limits: { usd: 2, maxTurns: 20 },
  ...over,
});

const about = { engagement: "t", node: "n1", step: "implement", run: "t/n1/implement/r0", refs: { branch: "work/n1", base: "main" } };

test("a case holds the contract as it read, each brief by hash, the facts, the limits and the commit the workspace stood at", async () => {
  const r = await repo();
  try {
    const c = await buildCase(new RepoAdapter(r.dir), { id: "n1", kind: "worktree", location: r.dir }, request(r.dir), about);
    const { at, ...rest } = c;
    assert.ok(!Number.isNaN(Date.parse(at)));
    assert.deepEqual(rest, {
      caseVersion: "0.1",
      engagement: "t",
      node: "n1",
      step: "implement",
      run: "t/n1/implement/r0",
      role: "implementer",
      model: "sonnet",
      readOnly: false,
      produces: ["report"],
      limits: { usd: 2, maxTurns: 20 },
      contract: { ref: join(r.dir, "contract.md"), sha256: sha("You implement.\n"), content: "You implement.\n" },
      context: {
        title: "Node one",
        briefs: [{ ref: "docs/brief.md", sha256: sha("the brief\n") }, { ref: "docs/missing.md", sha256: null }],
        facts: { lastValidateFailure: "T.one failed" },
      },
      // Where the node's workspace was: a replay keeps that path from its own agent.
      workspace: { branch: "work/n1", base: "main", location: r.dir, head: r.head, dirty: false, untracked: [] },
    } satisfies Omit<DispatchCase, "at">);
  } finally {
    await r.cleanup();
  }
});

test("a case from a workspace with work in progress carries the uncommitted change as a patch that applies, and names untracked files", async () => {
  const r = await repo();
  try {
    await writeFile(join(r.dir, "code.txt"), "one\ntwo\n");
    await writeFile(join(r.dir, "new file.txt"), "untracked\n");
    const c = await buildCase(new RepoAdapter(r.dir), { id: "n1", kind: "worktree", location: r.dir }, request(r.dir, { readOnly: true }), about);
    assert.equal(c.readOnly, true);
    assert.equal(c.workspace.head, r.head);
    assert.equal(c.workspace.dirty, true);
    assert.deepEqual(c.workspace.untracked, ["new file.txt"]);
    assert.ok(c.workspace.patch?.includes("+two"));

    // The point of keeping it: the commit plus the patch is the workspace the agent started from.
    await run("git", ["checkout", "-q", "--", "code.txt"], { cwd: r.dir });
    await writeFile(join(r.dir, "case.patch"), c.workspace.patch!);
    await run("git", ["apply", "case.patch"], { cwd: r.dir });
    assert.equal((await run("cat", ["code.txt"], { cwd: r.dir })).stdout, "one\ntwo\n");
  } finally {
    await r.cleanup();
  }
});

test("a case from somewhere that is not a repository, with a contract that cannot be read, says what it could not see", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-case-"));
  try {
    const c = await buildCase(new RepoAdapter(dir), { id: "n1", kind: "worktree", location: dir }, request(dir, { context: { key: "n1", briefRefs: [], facts: {} } }), about);
    assert.deepEqual(c.contract, { ref: join(dir, "contract.md"), sha256: null, content: null });
    assert.deepEqual(c.workspace, { branch: "work/n1", base: "main", location: dir, head: null, dirty: false, untracked: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ----- the controller -----

class MemLedger implements Ledger {
  nodes = new Map<string, NodePipelineState>();
  events: LedgerEventRecord[] = [];
  private seq = 0;
  async load() {
    return { nodes: [...this.nodes.values()].map((n) => structuredClone(n)), events: this.events, position: String(this.seq) };
  }
  async setNodeState(state: NodePipelineState) {
    this.nodes.set(state.nodeKey, structuredClone(state));
    return { ok: true as const, position: String(++this.seq) };
  }
  async append(event: LedgerEvent) {
    this.events.push({ at: new Date().toISOString(), event });
    return { ok: true as const, position: String(++this.seq) };
  }
}

const provider: Provider<unknown> = {
  info: () => ({ id: "fake", version: "0", requires: [] }),
  parseConfig: (raw) => raw,
  preflight: async () => [],
  deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: {} }], derivedFrom: { id: "fake", version: "0" } }),
  readiness: async () => ({ ready: true, blockedBy: [] }),
  nodeContext: async (_c, node) => ({ key: node.key, briefRefs: ["docs/brief.md"], facts: {} }),
  onTransition: async () => {},
};

const done: TaskResult = { exit: "done", artifacts: [{ kind: "report", ref: "/dev/null" }], spend: { usd: 0.1 } };
const failed: TaskResult = { exit: "failed", artifacts: [], spend: { usd: 0.1 } };

function spec(dir: string): EngagementSpec {
  return {
    name: "t",
    work: { provider: "fake", config: {} },
    roles: { implementer: { adapter: "fake", model: "sonnet" } },
    pipeline: {
      entry: "implement",
      guards: { maxRounds: 5, maxHops: 20 },
      steps: [{ id: "implement", kind: "agent", role: "implementer", contractRef: join(dir, "contract.md"), produces: ["report"], on: { done: "node-done", failed: "implement", blocked: "escalate" } }],
    },
  };
}

async function drive(dir: string, adapter: RepoAdapter, cases: boolean) {
  const ledger = new MemLedger();
  const lines: string[] = [];
  const c = new Controller(spec(dir), { provider, adapters: { fake: adapter }, observers: {}, ledger, cases, log: (l) => lines.push(l) });
  await c.plan();
  for (let i = 0; i < 8; i++) await c.tick();
  const dispatched = ledger.events.map((e) => e.event).filter((e) => e.kind === "dispatched");
  return { dispatched, lines, summary: await c.summary() };
}

test("the controller files one case per dispatch, before the task starts, and the ledger names it with its hash", async () => {
  const r = await repo();
  try {
    const adapter = new RepoAdapter(r.dir, [failed, done]);
    const { dispatched, summary } = await drive(r.dir, adapter, true);
    assert.deepEqual(summary.done, ["n1"]);
    assert.deepEqual(adapter.filed.map((f) => f.name), ["case-implement-g0r0.json", "case-implement-g0r1.json"], "one for each round");
    assert.deepEqual(
      dispatched.map((e) => e.kind === "dispatched" && e.case),
      adapter.filed.map((f) => ({ ref: `/ev/n1/${f.name}`, sha256: sha(f.content) })),
    );
    const first = JSON.parse(adapter.filed[0]!.content) as DispatchCase;
    assert.equal(first.run, dispatched[0]!.kind === "dispatched" ? dispatched[0]!.run?.id : "");
    assert.equal(first.workspace.head, r.head);
    assert.equal(first.contract.content, "You implement.\n");
    assert.deepEqual(first.context.briefs, [{ ref: "docs/brief.md", sha256: sha("the brief\n") }]);
    assert.equal(serializeCase(first).text, adapter.filed[0]!.content, "a case read back and written again is the same file");
  } finally {
    await r.cleanup();
  }
});

test("without the switch nothing is filed; a case that cannot be filed is one log line and the task is dispatched all the same", async () => {
  const r = await repo();
  try {
    const off = new RepoAdapter(r.dir, [done]);
    const quiet = await drive(r.dir, off, false);
    assert.deepEqual(off.filed, []);
    assert.ok(quiet.dispatched.every((e) => e.kind === "dispatched" && e.case === undefined));

    const full = new RepoAdapter(r.dir, [done]);
    full.refuseEvidence = true;
    const { dispatched, lines, summary } = await drive(r.dir, full, true);
    assert.deepEqual(summary.done, ["n1"]);
    assert.equal(full.requests.length, 1);
    assert.ok(dispatched[0]!.kind === "dispatched" && dispatched[0]!.case === undefined);
    assert.deepEqual(lines.filter((l) => l.includes("case")), ["n1: could not file the case for implement: disk full"]);
  } finally {
    await r.cleanup();
  }
});
