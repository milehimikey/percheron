import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Adapter, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "./contracts/adapter.js";
import type { Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState } from "./contracts/ledger.js";
import { Controller } from "./controller/controller.js";
import type { EngagementSpec, StepSpec } from "./controller/spec.js";
import { programOf, selftestPlan, selftestReport } from "./selftest.js";

const real: EngagementSpec = {
  name: "bench",
  engagement: { mode: "build", goalSpec: "/big/goal.md" },
  work: { provider: "workplan", config: { file: "plan.yaml" } },
  roles: { implementer: { adapter: "fake", model: "sonnet" }, reviewer: { adapter: "fake" }, critic: { adapter: "fake", model: "opus" } },
  scheduling: { maxConcurrent: 2 },
  decisions: { classes: ["api-shape"] },
  pipeline: {
    entry: "implement",
    guards: { maxRounds: 3, maxHops: 16 },
    steps: [
      { id: "implement", kind: "agent", role: "implementer", contractRef: "roles/implementer.md", produces: ["report", "decision"], on: { done: "validate", failed: "implement", blocked: "escalate" } },
      { id: "validate", kind: "check", run: [["env", "GRADLE_USER_HOME=/x", "./gradlew", "test"], ["./gradlew", "ktlintCheck"], ["terraform", "apply", "saved.plan"]], irreversible: true, on: { done: "review", failed: "implement" } },
      { id: "review", kind: "agent", role: "reviewer", contractRef: "roles/reviewer.md", produces: ["findings"], readOnly: true, parallelWith: ["critique"], on: { done: "merge-gate", failed: "implement", blocked: "escalate" } },
      { id: "critique", kind: "agent", role: "critic", contractRef: "roles/critic.md", produces: ["findings"], readOnly: true, parallelWith: ["review"], on: { done: "merge-gate", failed: "implement", blocked: "escalate" } },
      { id: "merge-gate", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "pr-merged", candidateRef: "pr", verdicts: ["merged"] }, on: { done: "node-done", failed: "escalate" } },
    ],
  },
};

test("programOf: the program a check runs, past env and its assignments", () => {
  assert.equal(programOf(["./gradlew", "test"]), "./gradlew");
  assert.equal(programOf(["env", "A=1", "B=2", "./gradlew", "test"]), "./gradlew");
  assert.equal(programOf(["env", "-u", "X=1", "sh", "-c", "x"]), "sh");
  assert.equal(programOf([]), undefined);
});

test("selftestPlan: the spec's steps, roles and routes are kept; the work, the checks' commands and the gates are replaced", () => {
  const plan = selftestPlan(real, { stamp: "20261121", base: "trunk" });
  const s = plan.spec;
  assert.equal(s.name, "bench-selftest-20261121");
  assert.deepEqual(s.roles, real.roles, "the same roles on the same adapters and models");
  assert.deepEqual(s.pipeline.steps.map((st) => st.id), ["implement", "validate", "review", "critique", "merge-gate"]);
  assert.equal(s.engagement?.goalSpec, undefined, "the real engagement's reading is not carried along");
  assert.equal(s.decisions?.fromGraph, "off");

  const [implement, validate, review, critique, gate] = s.pipeline.steps as [StepSpec, StepSpec, StepSpec, StepSpec, StepSpec];
  assert.ok(implement.kind === "agent" && review.kind === "agent" && critique.kind === "agent");
  assert.match(implement.contractRef, /roles\/selftest-writer\.md$/);
  assert.match(review.contractRef, /roles\/selftest-reader\.md$/);
  assert.deepEqual(implement.produces, ["report", "decision"], "it must hand in what the real step hands in");
  assert.deepEqual(review.parallelWith, ["critique"]);
  assert.equal(critique.role, "critic");

  // A check's own commands are never run: this one would apply a plan.
  assert.ok(validate.kind === "check");
  assert.equal(validate.irreversible, undefined);
  assert.deepEqual(validate.run.map((argv) => argv.at(-1)), ["./gradlew", "terraform"], "one probe per program");
  assert.ok(validate.run.every((argv) => argv[0] === "sh" && !argv[2]!.includes("gradlew") && !argv[2]!.includes("terraform")), "the program is an argument, never script text");
  assert.equal(validate.on["done"], "review");

  assert.ok(gate.kind === "check");
  assert.deepEqual(gate.run, [["true"]]);
  assert.deepEqual(plan.skipped.map((k) => k.step), ["validate", "merge-gate"]);
  assert.deepEqual(plan.branches, ["selftest/20261121/selftest-1", "selftest/20261121/selftest-2"], "as many nodes at once as the spec allows");
});

/** What the self-test writer hands in for a `decision` deliverable: an empty list. */
const NO_DECISIONS = join(mkdtempSync(join(tmpdir(), "selftest-")), "decision.md");
writeFileSync(NO_DECISIONS, "[]");

class MemLedger implements Ledger {
  nodes = new Map<string, NodePipelineState>();
  events: LedgerEventRecord[] = [];
  async load() {
    return { nodes: [...this.nodes.values()].map((n) => structuredClone(n)), events: this.events, position: "0" };
  }
  async setNodeState(state: NodePipelineState) {
    this.nodes.set(state.nodeKey, structuredClone(state));
    return { ok: true as const, position: "0" };
  }
  async append(event: LedgerEvent) {
    this.events.push({ at: new Date().toISOString(), event });
    return { ok: true as const, position: "0" };
  }
}

/** Does what each request asks for; a role named in `broken` exits blocked the way a denied write does. */
class Obliging implements Adapter {
  requests: TaskRequest[] = [];
  constructor(private readonly broken: string[] = [], private readonly missing: string[] = []) {}
  info() {
    return {
      id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const],
      guarantees: { readOnly: "harness" as const, budgetUsd: "harness" as const, maxTurns: "harness" as const, deadline: "harness" as const, cancel: true, workspaceConfinement: "harness" as const },
    };
  }
  async provisionWorkspace(nodeKey: string): Promise<WorkspaceRef> {
    return { id: nodeKey, kind: "worktree", location: `/ws/${nodeKey}` };
  }
  async releaseWorkspace() {}
  async createTask(request: TaskRequest): Promise<TaskRef> {
    this.requests.push(request);
    return { adapterId: "fake", id: String(this.requests.length) };
  }
  async status(ref: TaskRef): Promise<TaskStatus> {
    const request = this.requests[Number(ref.id) - 1]!;
    const result: TaskResult = this.broken.includes(request.role)
      ? { exit: "blocked", artifacts: [], spend: { usd: 0.01 }, summary: "could not write findings.md: permission denied" }
      : { exit: "done", artifacts: request.produces.map((kind) => ({ kind, ref: kind === "decision" ? NO_DECISIONS : "/dev/null" })), spend: { usd: 0.01 } };
    return { state: "exited", result };
  }
  async cancel() {}
  async exec(_ws: WorkspaceRef, command: string[]) {
    const program = command.at(-1)!;
    const gone = command[0] === "sh" && this.missing.includes(program);
    return { exitCode: gone ? 1 : 0, stdout: gone ? `FAILED ${program} is not installed or not executable in this environment` : "", stderr: "", durationMs: 0 };
  }
}

async function runSelftest(adapter: Obliging) {
  const plan = selftestPlan(real, { stamp: "t", base: "main" });
  const ledger = new MemLedger();
  const c = new Controller(plan.spec, { provider: plan.provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 30; i++) { await c.tick(); await new Promise((r) => setTimeout(r, 1)); }
  const { nodes, events } = await ledger.load();
  return { summary: await c.summary(), report: selftestReport(plan.spec, nodes, events), adapter };
}

test("a self-test run: every step of every node, the facts each agent needs, and a report with one line per step", async () => {
  const { summary, report, adapter } = await runSelftest(new Obliging());
  assert.deepEqual(summary.done.sort(), ["selftest-1", "selftest-2"]);
  assert.deepEqual(report.map((r) => [r.step, r.passed, r.failed, r.notReached]), [["implement", 2, 0, 0], ["validate", 2, 0, 0], ["review", 2, 0, 0], ["critique", 2, 0, 0], ["merge-gate", 2, 0, 0]]);
  const first = adapter.requests[0]!;
  assert.deepEqual(first.context.facts, { file: "selftest-t-selftest-1.md", branch: "selftest/t/selftest-1", base: "main" });
  assert.equal(first.model, "sonnet", "the role's own model");
  assert.ok(adapter.requests.some((r) => r.role === "critic" && r.model === "opus" && r.readOnly));
});

test("a self-test run names what is broken: a read-only role that cannot hand in, a program that is not installed", async () => {
  const denied = await runSelftest(new Obliging(["critic"]));
  assert.deepEqual(denied.summary.done, []);
  const critique = denied.report.find((r) => r.step === "critique")!;
  assert.equal(critique.failed, 2);
  assert.match(critique.problem ?? "", /selftest-1: exited blocked: could not write findings\.md: permission denied/);
  assert.equal(denied.adapter.requests.filter((r) => r.role === "implementer").length, 2, "the fault is reported once, not worked round by sending the writer back");

  const missing = await runSelftest(new Obliging([], ["terraform"]));
  const validate = missing.report.find((r) => r.step === "validate")!;
  assert.equal(validate.failed, 2);
  assert.match(validate.problem ?? "", /terraform is not installed/);
  assert.equal(missing.report.find((r) => r.step === "review")!.notReached, 2);
});
