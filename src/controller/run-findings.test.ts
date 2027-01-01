/**
 * Controller behaviour found wanting by a full end-to-end run (issues 48 to 59):
 * findings handed on from a single step and kept across a group's ticks, a
 * step answering for its own earlier findings, a run that stops when what is
 * left is held, retry at a named step, finished work sent back, several nodes
 * reopened at once, the base brought into a parked branch, and a wave held on
 * one question. In-memory doubles; no model calls.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Adapter, AdapterGuarantees, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { AcceptanceObserver, AcceptanceSpec, Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import type { Provider } from "../contracts/provider.js";
import type { WorkNode } from "../contracts/core.js";
import { Controller, measuresIn } from "./controller.js";
import type { EngagementSpec, StepSpec } from "./spec.js";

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
  of<K extends LedgerEvent["kind"]>(kind: K): Array<Extract<LedgerEvent, { kind: K }>> {
    return this.events.map((e) => e.event).filter((e): e is Extract<LedgerEvent, { kind: K }> => e.kind === kind);
  }
}

const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };

/** An adapter whose every task is answered by `answer(request)`; `running` holds a task back for that many polls. */
class Fake implements Adapter {
  requests: TaskRequest[] = [];
  polls = new Map<string, number>();
  running: (request: TaskRequest) => number = () => 0;
  execs: string[] = [];
  onExec: (command: string[]) => { exitCode: number; stdout?: string } = () => ({ exitCode: 0 });
  updateBase?: NonNullable<Adapter["updateBase"]>;
  constructor(private readonly answer: (request: TaskRequest) => TaskResult) {}
  info() {
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const], guarantees: HARNESS };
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
    const seen = (this.polls.get(ref.id) ?? 0) + 1;
    this.polls.set(ref.id, seen);
    if (seen <= this.running(request)) return { state: "running" };
    return { state: "exited", result: this.answer(request) };
  }
  async cancel() {}
  async exec(_ws: WorkspaceRef, command: string[]) {
    this.execs.push(command.join(" "));
    const r = this.onExec(command);
    return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: "", durationMs: 0 };
  }
}

function providerOf(nodes: WorkNode[], over: Partial<Provider<unknown>> = {}): Provider<unknown> {
  return {
    info: () => ({ id: "fake", version: "0", requires: [] }),
    parseConfig: (raw) => raw,
    preflight: async () => [],
    deriveGraph: async () => ({ nodes, derivedFrom: { id: "fake", version: "0" } }),
    readiness: async () => ({ ready: true, blockedBy: [] }),
    nodeContext: async (_c, node) => ({ key: node.key, briefRefs: [], facts: {} }),
    onTransition: async () => {},
    ...over,
  };
}

function specOf(steps: StepSpec[], over: Partial<EngagementSpec> = {}): EngagementSpec {
  return {
    name: "t",
    work: { provider: "fake", config: {} },
    roles: { implementer: { adapter: "fake" }, reviewer: { adapter: "fake" }, critic: { adapter: "fake" } },
    pipeline: { entry: steps[0]!.id, guards: { maxRounds: 3, maxHops: 30, noProgress: "off" }, steps },
    ...over,
  };
}

const stepOf = (request: TaskRequest) => request.idempotencyKey.split("/")[2]!;
const report = (exit: TaskResult["exit"] = "done"): TaskResult => ({ exit, artifacts: [{ kind: "report", ref: "/dev/null" }], spend: {} });

let dir: string | undefined;
async function findings(name: string, body: string): Promise<TaskResult["artifacts"]> {
  dir ??= await mkdtemp(join(tmpdir(), "percheron-findings-"));
  const ref = join(dir, `${name}-${Math.random().toString(36).slice(2)}.md`);
  await writeFile(ref, body);
  return [{ kind: "findings", ref }];
}

async function ticks(c: Controller, n: number) {
  for (let i = 0; i < n; i++) {
    await c.tick();
    await new Promise((r) => setTimeout(r, 2)); // a check started on one tick is collected on a later one
  }
}

const READ: StepSpec = { id: "read", kind: "agent", role: "reviewer", contractRef: "r.md", readOnly: true, produces: ["findings"], on: { done: "node-done", failed: "revise", blocked: "escalate" } };
const REVISE: StepSpec = { id: "revise", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "read", failed: "escalate" } };

test("#48: a single read-only step that exits failed hands its findings to the next step", async () => {
  let reads = 0;
  const bodies: string[] = [];
  const adapter = new Fake(() => report());
  const scripted = new Map<string, TaskResult>();
  const answer = async (request: TaskRequest): Promise<TaskResult> => {
    if (stepOf(request) !== "read") return report();
    reads += 1;
    const body = reads === 1 ? "- [major] doc.md:12 against §Intent: the intent names no actor" : "NO FINDINGS\n- checked every section";
    bodies.push(body);
    return { exit: reads === 1 ? "failed" : "done", artifacts: await findings("read", body), spend: {} };
  };
  adapter.status = async (ref) => {
    const request = adapter.requests[Number(ref.id) - 1]!;
    if (!scripted.has(ref.id)) scripted.set(ref.id, await answer(request));
    return { state: "exited", result: scripted.get(ref.id)! };
  };
  const ledger = new MemLedger();
  const c = new Controller(specOf([READ, REVISE]), { provider: providerOf([{ key: "n1", dependsOn: [], meta: {} }]), adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await ticks(c, 8);
  assert.deepEqual((await c.summary()).done, ["n1"]);
  const reviser = adapter.requests.find((r) => stepOf(r) === "revise")!;
  assert.match(reviser.context.facts["lastValidateFailure"] ?? "", /^read findings:\n- \[major\] doc\.md:12 against §Intent: the intent names no actor/, "the reviser is told why the document came back");

  // #57: the reader's second pass is handed its own first findings and has to answer for them.
  const second = adapter.requests.filter((r) => stepOf(r) === "read")[1]!;
  assert.match(second.context.facts["priorFindings"] ?? "", /the intent names no actor/);
  assert.equal(adapter.requests.filter((r) => stepOf(r) === "read")[0]!.context.facts["priorFindings"], undefined, "a first pass has nothing to answer for");
  assert.equal(ledger.nodes.get("n1")!.refs["findings:read"], undefined, "a pass that found nothing leaves nothing open");

  // What each pass found is on the ledger as structure: the clean pass too, and never the sentence.
  const found = ledger.of("found");
  assert.deepEqual(found.map((e) => [e.nodeKey, e.stepId, e.findings]), [
    ["n1", "read", [{ severity: "major", at: "doc.md:12", against: "§Intent", line: 1 }]],
    ["n1", "read", []],
  ]);
  assert.ok(!JSON.stringify(found).includes("names no actor"));
  assert.equal(second.context.facts["findingClasses"], undefined, "an engagement with no finding classes names none");
});

test("with findings.classes a reviewing step is told the classes, and a finding outside them is dropped on the record without changing the verdict", async () => {
  const body = "- [major] [test-honesty] a.kt:1 against doc.md:9: asserts nothing\n- [major] [style] a.kt:2 against doc.md:3: a name\n- [minor] a.kt:3 against doc.md:4: no class";
  const artifacts = await findings("read", body);
  const adapter = new Fake((request) => (stepOf(request) === "read" ? { exit: "failed", artifacts, spend: {} } : report()));
  const ledger = new MemLedger();
  const escalating: StepSpec = { ...READ, on: { done: "node-done", failed: "escalate", blocked: "escalate" } };
  const c = new Controller(specOf([escalating], { findings: { classes: ["test-honesty", "spec-fidelity"] } }), { provider: providerOf([{ key: "n1", dependsOn: [], meta: {} }]), adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await ticks(c, 4);
  assert.equal(adapter.requests[0]!.context.facts["findingClasses"], "test-honesty,spec-fidelity");
  const [found] = ledger.of("found");
  assert.deepEqual(found!.findings, [{ severity: "major", class: "test-honesty", at: "a.kt:1", against: "doc.md:9", line: 1 }]);
  assert.equal(found!.dropped?.length, 2);
  assert.deepEqual((await c.summary()).escalated, ["n1"], "the step's exit still routes the node");
});

test("a group keeps a failing member's findings when the other member exits on a later tick, and each member is handed only its own", async () => {
  const review: StepSpec = { id: "review", kind: "agent", role: "reviewer", contractRef: "r.md", readOnly: true, parallelWith: ["critique"], produces: ["findings"], on: { done: "node-done", failed: "implement", blocked: "escalate" } };
  const critique: StepSpec = { id: "critique", kind: "agent", role: "critic", contractRef: "c.md", readOnly: true, parallelWith: ["review"], produces: ["findings"], on: { done: "node-done", failed: "implement", blocked: "escalate" } };
  const implement: StepSpec = { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "review", failed: "escalate" } };
  const results = new Map<string, TaskResult>();
  let round = 0;
  const adapter = new Fake(() => report());
  adapter.running = (request) => (stepOf(request) === "critique" ? 3 : 0); // the critic takes three more ticks than the reviewer
  adapter.status = async (ref) => {
    const request = adapter.requests[Number(ref.id) - 1]!;
    const seen = (adapter.polls.get(ref.id) ?? 0) + 1;
    adapter.polls.set(ref.id, seen);
    if (seen <= adapter.running(request)) return { state: "running" };
    if (!results.has(ref.id)) {
      const step = stepOf(request);
      if (step === "implement") { round += 1; results.set(ref.id, report()); }
      else if (step === "review") results.set(ref.id, round === 1 ? { exit: "failed", artifacts: await findings("review", "- [blocker] a.kt:3 against INV-2: not enforced"), spend: {} } : { exit: "done", artifacts: await findings("review", "NO FINDINGS"), spend: {} });
      else results.set(ref.id, { exit: "done", artifacts: await findings("critique", round === 1 ? "- [minor] a.kt:9 against §Scenarios: weak assertion" : "NO FINDINGS"), spend: {} });
    }
    return { state: "exited", result: results.get(ref.id)! };
  };
  const ledger = new MemLedger();
  const c = new Controller(specOf([implement, review, critique]), { provider: providerOf([{ key: "n1", dependsOn: [], meta: {} }]), adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await ticks(c, 20);
  assert.deepEqual((await c.summary()).done, ["n1"]);
  const again = adapter.requests.filter((r) => stepOf(r) === "implement")[1]!;
  assert.match(again.context.facts["lastValidateFailure"] ?? "", /review findings:\n- \[blocker\] a\.kt:3 against INV-2: not enforced/, "the reviewer exited three ticks before the group joined; its findings still reach the implementer");
  const reviews = adapter.requests.filter((r) => stepOf(r) === "review");
  const critiques = adapter.requests.filter((r) => stepOf(r) === "critique");
  assert.match(reviews[1]!.context.facts["priorFindings"] ?? "", /INV-2/);
  assert.match(critiques[1]!.context.facts["priorFindings"] ?? "", /weak assertion/);
  assert.doesNotMatch(critiques[1]!.context.facts["priorFindings"] ?? "", /INV-2/, "the critic is never handed the reviewer's findings");
});

test("#50: a run whose remaining nodes are held by the provider stops and says so; reopen warns when the hold is still there", async () => {
  const nodes: WorkNode[] = [
    { key: "a", dependsOn: [], meta: {} },
    { key: "b", dependsOn: [], meta: { held: "human" } },
    { key: "c", dependsOn: ["b"], meta: {} },
  ];
  const gate: StepSpec = { id: "gate", kind: "human", gate: { summary: "sign" }, acceptance: { observer: "sign-off", candidateRef: "", verdicts: [] }, on: { done: "node-done", failed: "escalate" } };
  const work: StepSpec = { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "gate", failed: "escalate", blocked: "escalate" } };
  const lines: string[] = [];
  const ledger = new MemLedger();
  const c = new Controller(specOf([work, gate]), { provider: providerOf(nodes), adapters: { fake: new Fake(() => report()) }, observers: {}, ledger, log: (l) => lines.push(l) });
  const summary = await c.runUntilSettled({ pollMs: 1, maxTicks: 60 });
  assert.deepEqual(summary.parked, ["a"]);
  assert.deepEqual(summary.pending, ["b", "c"]);
  const stop = lines.find((l) => l.startsWith("stopping:"));
  assert.ok(stop, `the run idled to its tick limit instead of stopping:\n${lines.join("\n")}`);
  assert.match(stop, /b is held by the provider \(human\).*c waits behind b \(held\)/);

  // A node that escalated, and that the provider goes on holding after the reopen because the spec names no onReopen.
  const held: WorkNode[] = [{ key: "n1", dependsOn: [], meta: {} }];
  let escalated = false;
  const provider = providerOf(held, {
    deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: escalated ? { held: "human" } : {} }], derivedFrom: { id: "fake", version: "0" } }),
    onTransition: async (_c, _k, t) => { if (t.to === "held") escalated = true; if (t.to === "planned") escalated = false; },
  });
  const said: string[] = [];
  const spec = specOf([{ ...work, on: { done: "node-done", blocked: "escalate" } }], { work: { provider: "fake", config: {}, transitions: { onEscalate: "held" } } });
  const c2 = new Controller(spec, { provider, adapters: { fake: new Fake(() => report("blocked")) }, observers: {}, ledger: new MemLedger(), log: (l) => said.push(l) });
  await ticks(c2, 4);
  assert.deepEqual((await c2.summary()).escalated, ["n1"]);
  await c2.reopen("n1", "answered");
  assert.ok(said.some((l) => /n1: WARNING: the provider still holds this node \(human\).*no `transitions\.onReopen`/.test(l)), said.join("\n"));

  // With onReopen the provider lets go, and nothing is warned about.
  escalated = false;
  const quiet: string[] = [];
  const spec3 = specOf([{ ...work, on: { done: "node-done", blocked: "escalate" } }], { work: { provider: "fake", config: {}, transitions: { onEscalate: "held", onReopen: "planned" } } });
  const c3 = new Controller(spec3, { provider, adapters: { fake: new Fake(() => report("blocked")) }, observers: {}, ledger: new MemLedger(), log: (l) => quiet.push(l) });
  await ticks(c3, 4);
  await c3.reopen("n1", "answered");
  assert.ok(!quiet.some((l) => l.includes("WARNING")), quiet.join("\n"));
});

test("#54: retry --at resumes at a later check without running the agent again, and passes no gate and no other irreversible step", async () => {
  const steps: StepSpec[] = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "validate", blocked: "escalate", failed: "escalate" } },
    { id: "validate", kind: "check", run: [["em", "validate", "{key}"]], on: { done: "gate", failed: "implement" } },
    { id: "gate", kind: "human", gate: { summary: "merge" }, acceptance: { observer: "seen", candidateRef: "branch", verdicts: ["merged"] }, on: { done: "apply", failed: "escalate" } },
    { id: "apply", kind: "check", run: [["apply"]], irreversible: true, on: { done: "node-done", failed: "escalate" } },
  ];
  let fixed = false;
  // The check fails on a path the harness got wrong; the implementer, sent back, says so and stops.
  const adapter = new Fake((request) => (adapter.requests.indexOf(request) === 0 ? report() : report("blocked")));
  adapter.onExec = (cmd) => ({ exitCode: cmd[0] === "em" && !fixed ? 1 : 0, stdout: "FAILED cannot read ../model/x.em" });
  const never: AcceptanceObserver = { id: "seen", check: async () => ({ satisfied: false, evidence: [] }) };
  const ledger = new MemLedger();
  const c = new Controller(specOf(steps), { provider: providerOf([{ key: "n1", dependsOn: [], meta: { branch: "impl/n1" } }]), adapters: { fake: adapter }, observers: { seen: never }, ledger, log: () => {} });
  await ticks(c, 8);
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  assert.equal(ledger.nodes.get("n1")!.escalatedAt, "implement");
  assert.equal(adapter.requests.length, 2);

  await assert.rejects(c.retry("n1", "x", undefined, { at: "nowhere" }), /"nowhere" is not a step of this pipeline/);
  await assert.rejects(c.retry("n1", "x", undefined, { at: "apply" }), /"apply" is irreversible/);
  await assert.rejects(c.retry("n1", "x", undefined, { at: "gate" }), /beyond the gate gate/);
  assert.equal(ledger.nodes.get("n1")!.terminal, "escalated", "a refused retry changes nothing");

  fixed = true; // the path in the spec was corrected
  assert.equal(await c.retry("n1", "the model path in the spec was wrong", "mikey", { at: "validate" }), "validate");
  await ticks(c, 4);
  assert.deepEqual((await c.summary()).parked, ["n1"]);
  assert.equal(adapter.requests.length, 2, "the implementer is not run again on finished work");
  assert.equal(ledger.of("reopened").at(-1)!.stepId, "validate");
});

test("#52, #55: finished work is sent back only when asked for by name, and several nodes are reopened together or not at all", async () => {
  const work: StepSpec = { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "node-done", blocked: "escalate", failed: "escalate" } };
  const nodes: WorkNode[] = ["a", "b", "c"].map((key) => ({ key, dependsOn: [], meta: {} }));
  const adapter = new Fake((request) => (request.context.key === "a" || request.context.facts["humanNote"] ? report() : report("blocked")));
  const ledger = new MemLedger();
  const c = new Controller(specOf([work]), { provider: providerOf(nodes), adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await ticks(c, 4);
  assert.deepEqual(await c.summary(), { done: ["a"], escalated: ["b", "c"], parked: [], pending: [] });

  // One mistyped key reopens nothing.
  await assert.rejects(c.reopenMany(["b", "sea"], "one answer"), /"sea" is not a node of this engagement; nothing was reopened/);
  assert.equal(ledger.nodes.get("b")!.terminal, "escalated");
  // A done node is refused unless it is asked for.
  await assert.rejects(c.reopenMany(["b", "a"], "one answer"), /"a" is done; there is nothing to reopen\. To send finished work back, say so with `--done`/);

  assert.deepEqual(await c.reopenMany(["b", "c"], "the shared route belongs to b", { feedback: "b owns the route; c calls it", by: "mikey" }), ["b", "c"]);
  await ticks(c, 4);
  assert.deepEqual((await c.summary()).done, ["a", "b", "c"]);
  const notes = adapter.requests.filter((r) => r.context.facts["humanNote"]).map((r) => `${r.context.key}: ${r.context.facts["humanNote"]}`);
  assert.deepEqual(notes, ["b: b owns the route; c calls it", "c: b owns the route; c calls it"]);

  await c.reopen("a", "one field is wrong", { done: true, feedback: "the amount is in cents" });
  assert.equal(ledger.nodes.get("a")!.terminal, undefined);
  assert.equal(ledger.nodes.get("a")!.generation, 1);
  await ticks(c, 3);
  assert.equal(adapter.requests.at(-1)!.context.facts["humanNote"], "the amount is in cents");
  assert.deepEqual((await c.summary()).done, ["a", "b", "c"]);

  // A provider that records the node as merged would have it adopted as done again at once.
  const merged = new Controller(specOf([work]), { provider: providerOf([{ key: "a", dependsOn: [], meta: { state: "merged" } }]), adapters: { fake: adapter }, observers: {}, ledger: new MemLedger(), log: () => {} });
  await ticks(merged, 2);
  await assert.rejects(merged.reopen("a", "x", { done: true }), /the provider records it as merged; the spec names no `transitions\.onReopen`/);
});

test("#51: a parked node whose base moved has the base merged in and its checks run again before the gate stands; a conflict goes to the writer by name", async () => {
  const steps = (conflicts?: string): StepSpec[] => [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "validate", failed: "escalate" } },
    { id: "validate", kind: "check", run: [["test", "{key}"]], on: { done: "gate", failed: "implement" } },
    { id: "gate", kind: "human", gate: { summary: "merge" }, acceptance: { observer: "seen", candidateRef: "branch", verdicts: ["merged"] }, whenBaseMoves: { recheck: ["validate"], ...(conflicts ? { conflicts } : {}) }, on: { done: "node-done", failed: "escalate" } },
  ];
  const nodes: WorkNode[] = ["a", "b"].map((key) => ({ key, dependsOn: [], meta: { branch: `impl/${key}`, base: "trunk" } }));
  const mergedBranches = new Set<string>();
  const asked: AcceptanceSpec[] = [];
  const seen: AcceptanceObserver = { id: "seen", check: async (a) => { asked.push(a); return { satisfied: mergedBranches.has(a.candidate), evidence: [] }; } };

  // The base as each branch has it: every merge of another node moves it on by one.
  const run = async (conflicts: string | undefined, behaviour: "clean" | "conflict") => {
    const adapter = new Fake(() => report());
    const has = new Map<string, number>([["a", 0], ["b", 0]]);
    let base = 0;
    adapter.updateBase = async (key, request) => {
      assert.equal(request.base, "trunk");
      const from = has.get(key)!;
      if (from === base) return { from: `c${from}`, to: `c${from}`, merged: true, mergeRef: "trunk" };
      if (behaviour === "conflict") return { from: `c${from}`, to: `c${from}`, merged: false, conflicts: ["web/tab.tsx"], mergeRef: "trunk" };
      has.set(key, base);
      return { from: `c${from}`, to: `c${base}`, merged: true, mergeRef: "trunk" };
    };
    const ledger = new MemLedger();
    const lines: string[] = [];
    const c = new Controller(specOf(steps(conflicts)), { provider: providerOf(nodes), adapters: { fake: adapter }, observers: { seen }, ledger, log: (l) => lines.push(l) });
    await ticks(c, 6);
    assert.deepEqual((await c.summary()).parked, ["a", "b"]);
    const tests = () => adapter.execs.filter((e) => e.startsWith("test "));
    assert.deepEqual(tests(), ["test a", "test b"]);
    // A person merges a: its gate clears, and the base b was cut from has moved.
    mergedBranches.add("impl/a");
    base += 1;
    await ticks(c, 6);
    mergedBranches.clear();
    return { adapter, ledger, c, tests, lines };
  };

  const clean = await run("implement", "clean");
  assert.deepEqual((await clean.c.summary()).done, ["a"]);
  assert.deepEqual((await clean.c.summary()).parked, ["b"], "b is back at its gate");
  assert.deepEqual(clean.tests(), ["test a", "test b", "test b"], "b's check ran again on the merged result");
  assert.equal(clean.adapter.requests.length, 2, "no agent ran for it");
  assert.deepEqual(clean.ledger.of("base-updated"), [{ kind: "base-updated", nodeKey: "b", base: "trunk", from: "c0", to: "c1", merged: true }]);
  const b = clean.ledger.nodes.get("b")!;
  assert.equal(b.rounds, undefined, "the refresh spends none of the work's rounds");
  assert.equal(b.recheck, undefined);
  assert.equal(asked.at(-1)!.base, "trunk", "the observer is told which branch the node merges into");

  const hard = await run("implement", "conflict");
  const sent = hard.adapter.requests.at(-1)!;
  assert.equal(`${sent.context.key}/${stepOf(sent)}`, "b/implement");
  assert.match(sent.context.facts["lastValidateFailure"] ?? "", /merging it into your branch conflicts in: web\/tab\.tsx\. Run `git merge trunk`/);

  const stop = await run(undefined, "conflict");
  assert.deepEqual((await stop.c.summary()).escalated, ["b"]);
  assert.match(stop.ledger.of("escalated").at(-1)!.summary, /gate gate: the base trunk has moved and no longer merges into the branch \(conflicts in web\/tab\.tsx\)/);
  assert.equal(stop.ledger.nodes.get("b")!.escalatedAt, "gate", "retry puts it back at the gate once the merge is done by hand");
});

test("#55: with holdWhen, the wave stops starting nodes once enough have escalated at one step; reopened nodes still start, and the run says why it stopped", async () => {
  const work: StepSpec = { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "node-done", blocked: "escalate", failed: "escalate" } };
  const nodes: WorkNode[] = ["a", "b", "c", "d", "e"].map((key) => ({ key, dependsOn: [], meta: {} }));
  const adapter = new Fake((request) => (request.context.facts["humanNote"] || ["d", "e"].includes(request.context.key) ? report() : report("blocked")));
  const ledger = new MemLedger();
  const lines: string[] = [];
  const spec = specOf([work], { scheduling: { maxConcurrent: 2, holdWhen: { escalatedAtStep: 2 } } });
  const c = new Controller(spec, { provider: providerOf(nodes), adapters: { fake: adapter }, observers: {}, ledger, log: (l) => lines.push(l) });
  const summary = await c.runUntilSettled({ pollMs: 1, maxTicks: 60 });
  assert.deepEqual(summary.escalated, ["a", "b"]);
  assert.deepEqual(summary.pending, ["c", "d", "e"], "the rest of the wave was not sent into the same question");
  assert.equal(adapter.requests.length, 2);
  assert.ok(lines.some((l) => /^no new node is started: 2 nodes stand escalated at implement \(a, b\)/.test(l)), lines.join("\n"));
  assert.match(lines.find((l) => l.startsWith("stopping:")) ?? "", /c is not started: 2 nodes stand escalated at implement/);

  await c.reopenMany(["a", "b"], "one answer for both", { feedback: "the route is shared; a owns it" });
  const after = await c.runUntilSettled({ pollMs: 1, maxTicks: 60 });
  assert.deepEqual(after.escalated, ["c"], "c meets the question on its own, which is below the threshold");
  assert.deepEqual(after.done, ["a", "b", "d", "e"]);
  assert.ok(lines.some((l) => l.startsWith("new nodes are started again")));
});

test("measuresIn: a MEASURE line is a slug and a number; anything near it is output", () => {
  assert.deepEqual(
    measuresIn(["mutating com.shed.loan.*", "MEASURE mutants 38", "MEASURE strength 85.3", "MEASURE net.change -2", "MEASURE strength", "MEASURE Bad 1", " MEASURE indented 1", "MEASURE words one two", "MEASURE strength 90"].join("\n")),
    { mutants: 38, strength: 90, "net.change": -2 },
    "the last value of a name stands",
  );
  assert.deepEqual(measuresIn(""), {});
  assert.equal(Object.keys(measuresIn(Array.from({ length: 40 }, (_, i) => `MEASURE m${i} ${i}`).join("\n"))).length, 24, "a command that prints more is reporting, not measuring");
});

test("a check's MEASURE lines are recorded beside its verdict, pass or fail, and route nothing", async () => {
  const PROBE: StepSpec = { id: "probe", kind: "check", run: [["sh", "probe.sh"], ["sh", "gate.sh"]], on: { done: "node-done", failed: "escalate" } };
  const adapter = new Fake(() => report());
  adapter.onExec = (command) => (command[1] === "probe.sh" ? { exitCode: 0, stdout: "SURVIVED a.kt:3\nMEASURE survived 1\nMEASURE strength 50\n" } : { exitCode: 1, stdout: "MEASURE gate 0\nFAILED the gate\n" });
  const ledger = new MemLedger();
  const c = new Controller(specOf([PROBE]), { provider: providerOf([{ key: "n1", dependsOn: [], meta: {} }]), adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await ticks(c, 4);
  const [check] = ledger.of("check");
  assert.equal(check!.pass, false, "the exit code is the verdict");
  assert.deepEqual(check!.measures, { survived: 1, strength: 50, gate: 0 }, "a low number sent nothing back; the failing command did");
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
});
