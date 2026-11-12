/**
 * The decision loop end to end on in-memory doubles: an agent records a
 * decision, later dispatches are handed it, a human overrules it, and only
 * the nodes that consumed it go back through the pipeline.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Adapter, TaskRef, TaskRequest, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { WorkGraph } from "../contracts/core.js";
import type { DecisionRecord } from "../contracts/decision.js";
import type { Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import type { Provider } from "../contracts/provider.js";
import { Controller } from "./controller.js";
import { admit, foldDecisions, normalizeDecisions, parseDecisionArtifact, staleNodes, type DecisionIndex } from "./decisions.js";
import type { EngagementSpec } from "./spec.js";

class MemLedger implements Ledger {
  nodes = new Map<string, NodePipelineState>();
  events: LedgerEventRecord[] = [];
  private seq = 0;
  async load() {
    return { nodes: [...this.nodes.values()].map((n) => structuredClone(n)), events: [...this.events], position: String(this.seq) };
  }
  async setNodeState(state: NodePipelineState) {
    this.nodes.set(state.nodeKey, structuredClone(state));
    return { ok: true as const, position: String(++this.seq) };
  }
  async append(event: LedgerEvent) {
    this.events.push({ at: new Date().toISOString(), event });
    return { ok: true as const, position: String(++this.seq) };
  }
  of<K extends LedgerEvent["kind"]>(kind: K) {
    return this.events.map((e) => e.event).filter((e): e is Extract<LedgerEvent, { kind: K }> => e.kind === kind);
  }
}

/** Every task exits `done` with a report and whatever decision artifact the test set for its node. */
class DecidingAdapter implements Adapter {
  requests: TaskRequest[] = [];
  cancelled: string[] = [];
  /** node key → the text of its `decision` artifact. */
  decisionText = new Map<string, string>();
  constructor(private readonly dir: string) {}
  info() {
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const] };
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
    const file = join(this.dir, `decision-${ref.id}.md`);
    await writeFile(file, this.decisionText.get(request.context.key) ?? "[]");
    return {
      state: "exited",
      result: { exit: "done", artifacts: [{ kind: "report", ref: "/dev/null" }, { kind: "decision", ref: file }], spend: {} },
    };
  }
  async cancel(ref: TaskRef) {
    this.cancelled.push(ref.id);
  }
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  }
  for(nodeKey: string) {
    return this.requests.filter((r) => r.context.key === nodeKey);
  }
}

// a ← b ← d, and c on its own.
const graph: WorkGraph = {
  nodes: [
    { key: "a", dependsOn: [], meta: {} },
    { key: "b", dependsOn: ["a"], meta: {} },
    { key: "c", dependsOn: [], meta: {} },
    { key: "d", dependsOn: ["b"], meta: {} },
  ],
  derivedFrom: { id: "fake", version: "0" },
};

const provider: Provider<unknown> = {
  info: () => ({ id: "fake", version: "0", requires: [] }),
  parseConfig: (raw) => raw,
  preflight: async () => [],
  deriveGraph: async () => graph,
  readiness: async () => ({ ready: true, blockedBy: [] }),
  nodeContext: async (_c, node) => ({ key: node.key, briefRefs: [], facts: {} }),
  onTransition: async () => {},
};

const spec = (classes?: string[]): EngagementSpec => ({
  name: "t",
  work: { provider: "fake", config: {} },
  roles: { implementer: { adapter: "fake", model: "m1" } },
  pipeline: {
    entry: "implement",
    guards: { maxRounds: 5, maxHops: 20 },
    steps: [
      {
        id: "implement",
        kind: "agent",
        role: "implementer",
        contractRef: "roles/implementer.md",
        produces: ["report", "decision"],
        on: { done: "node-done", failed: "escalate", blocked: "escalate" },
      },
    ],
  },
  ...(classes ? { decisions: { classes } } : {}),
});

const idFormat = (choice: string) =>
  JSON.stringify([
    {
      key: "id-format",
      class: "naming",
      question: "What form do loan ids take?",
      options: [
        { id: "uuid", text: "Random UUIDs" },
        { id: "slug", text: "Readable slugs" },
      ],
      choice,
      basis: ["docs/model.md:12"],
      confidence: "medium",
      reversibility: "costly",
    },
  ]);

async function setup(s: EngagementSpec = spec()) {
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-decisions-")));
  const ledger = new MemLedger();
  const controller = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await controller.plan();
  const settle = async (ticks = 12) => {
    for (let i = 0; i < ticks; i++) await controller.tick();
    return controller.summary();
  };
  return { adapter, ledger, controller, settle };
}

const ID = "t/a/id-format";

test("a recorded decision is handed to downstream dispatches and the handover is on the ledger", async () => {
  const { adapter, ledger, settle } = await setup();
  adapter.decisionText.set("a", idFormat("uuid"));
  const summary = await settle();
  assert.deepEqual(summary.done.sort(), ["a", "b", "c", "d"]);

  const inputsOf = (node: string) => ledger.of("dispatched").filter((e) => e.nodeKey === node).map((e) => e.inputs?.decisions ?? []);
  assert.deepEqual(inputsOf("a"), [[]], "nothing was in force when a was dispatched");
  assert.deepEqual(inputsOf("b"), [[{ kind: "decision", id: ID, version: "1" }]]);
  assert.deepEqual(inputsOf("d"), [[{ kind: "decision", id: ID, version: "1" }]], "d waits on b, which waits on a");
  assert.deepEqual(inputsOf("c"), [[]], "c is not downstream of a");

  const handed = JSON.parse(adapter.for("b")[0]!.context.facts["decisionsInForce"]!) as Array<{ id: string; choice: string }>;
  assert.deepEqual(handed.map((h) => [h.id, h.choice]), [[ID, "uuid"]]);
  assert.equal(adapter.for("c")[0]!.context.facts["decisionsInForce"], undefined);
});

test("an overrule reopens the nodes that consumed the decision and leaves the others alone", async () => {
  const { adapter, ledger, controller, settle } = await setup();
  adapter.decisionText.set("a", idFormat("uuid"));
  await settle();

  const dry = await controller.rule(ID, { outcome: "overrule", replacementChoice: "slug", reason: "ids appear in emails" }, { dryRun: true });
  assert.deepEqual(dry.reopened, ["a", "b", "d"]);
  assert.equal(ledger.of("ruled").length, 0, "a dry run writes nothing");
  assert.equal(ledger.nodes.get("a")?.terminal, "done");

  const res = await controller.rule(ID, { outcome: "overrule", replacementChoice: "slug", reason: "ids appear in emails", by: "mk" });
  assert.deepEqual(res.reopened, ["a", "b", "d"]);
  assert.equal(res.ruling.decision.version, "1", "the ruling names the version the human saw");
  for (const key of ["a", "b", "d"]) {
    const s = ledger.nodes.get(key)!;
    assert.deepEqual([s.terminal, s.stepId, s.generation], [undefined, null, 1], key);
  }
  const c = ledger.nodes.get("c")!;
  assert.deepEqual([c.terminal, c.generation], ["done", undefined], "c never consumed it");
  assert.deepEqual(ledger.of("reopened").map((e) => e.nodeKey), ["a", "b", "d"]);

  // The rerun: a goes first and is told what was overruled; b waits for a.
  // (A node enters its step on one tick and dispatches on the next.)
  const before = adapter.requests.length;
  await controller.tick();
  await controller.tick();
  const rerun = adapter.requests.slice(before);
  assert.deepEqual(rerun.map((r) => r.context.key), ["a"]);
  assert.match(rerun[0]!.context.facts["lastValidateFailure"]!, /overruled the choice "Random UUIDs" and chose "Readable slugs"/);
  assert.match(rerun[0]!.context.facts["lastValidateFailure"]!, /ids appear in emails/);
  assert.deepEqual(rerun[0]!.inputs?.decisions, [{ kind: "decision", id: ID, version: "2" }]);
  assert.notEqual(rerun[0]!.idempotencyKey, adapter.for("a")[0]!.idempotencyKey, "a new generation is a new task");

  // a's agent stubbornly writes the old choice again. The human's ruling stands.
  const summary = await settle();
  assert.deepEqual(summary.done.sort(), ["a", "b", "c", "d"]);
  const now = foldDecisions(ledger.events).get(ID)!;
  assert.deepEqual([now.record.choice, now.record.ref.version, now.status], ["slug", "2", "overruled"]);
  assert.match(ledger.of("decided").filter((e) => e.nodeKey === "a").at(-1)!.dropped![0]!, /a human has already ruled/);
  assert.equal(adapter.for("c").length, 1, "c ran once");
  assert.deepEqual(adapter.for("b").at(-1)!.inputs?.decisions, [{ kind: "decision", id: ID, version: "2" }]);

  // Nothing is stale any more: overruling back would reopen all three again, a fresh confirm none.
  const again = await controller.rule(ID, { outcome: "confirm" }, { dryRun: true });
  assert.deepEqual(again.reopened, []);
});

test("confirm and confirm-with-exception record a ruling and reopen nothing", async () => {
  const { adapter, ledger, controller, settle } = await setup();
  adapter.decisionText.set("a", idFormat("uuid"));
  await settle();
  await assert.rejects(controller.rule(ID, { outcome: "confirm-with-exception" }), /needs a reason/);
  await assert.rejects(controller.rule(ID, { outcome: "overrule", replacementChoice: "uuid", reason: "x" }), /already the choice in force/);
  await assert.rejects(controller.rule(ID, { outcome: "overrule", replacementChoice: "nope", reason: "x" }), /one of: uuid, slug/);
  await assert.rejects(controller.rule("t/a/missing", { outcome: "confirm" }), /no decision/);

  const res = await controller.rule(ID, { outcome: "confirm-with-exception", reason: "fine, except for legacy imports" });
  assert.deepEqual(res.reopened, []);
  assert.equal(ledger.of("reopened").length, 0);
  const queue = await controller.decisions();
  assert.deepEqual(queue.map((d) => [d.record.ref.id, d.status, d.consumers]), [[ID, "confirmed", 2]]);
});

test("the boundary refuses decisions with no basis or an undeclared class, and names why", async () => {
  const { adapter, ledger, settle } = await setup(spec(["naming"]));
  adapter.decisionText.set(
    "a",
    JSON.stringify([
      { key: "no-basis", class: "naming", question: "q?", options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }], choice: "x", basis: [], confidence: "high", reversibility: "cheap" },
      { key: "bad-class", class: "vibes", question: "q?", options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }], choice: "x", basis: ["a.md:1"], confidence: "high", reversibility: "cheap" },
      { key: "good", class: "naming", question: "q?", options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }], choice: "x", basis: ["a.md:1"], confidence: "high", reversibility: "cheap" },
    ]),
  );
  await settle();
  const decided = ledger.of("decided").find((e) => e.nodeKey === "a")!;
  assert.deepEqual(decided.decisions.map((d) => d.ref.id), ["t/a/good"]);
  assert.equal(decided.decisions[0]!.madeBy.model, "m1");
  assert.match(decided.dropped![0]!, /no-basis: no `basis`/);
  assert.match(decided.dropped![1]!, /bad-class: class "vibes" is not one of/);
});

test("a decision artifact that is not a list fails the step", async () => {
  const { adapter, ledger, settle } = await setup();
  adapter.decisionText.set("a", "I decided to use UUIDs.");
  const summary = await settle();
  assert.ok(summary.escalated.includes("a"));
  assert.equal(ledger.of("exited").find((e) => e.nodeKey === "a" && e.stepId === "implement")?.exit, "failed");
  assert.equal(ledger.of("decided").filter((e) => e.nodeKey === "a").length, 0);
});

// ----- the fold, on its own -----

const rec = (id: string, choice: string): DecisionRecord => ({
  ref: { kind: "decision", id, version: "1" },
  class: "naming",
  scope: { level: "node", ref: { kind: "node", id: "t/a" } },
  question: "q?",
  options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }],
  choice,
  basis: [{ cite: "a.md:1" }],
  confidence: "low",
  reversibility: "cheap",
  claimedDependents: [],
  madeBy: { role: "implementer", run: { kind: "run", id: "r" } },
  decidedAt: "2026-11-11T00:00:00Z",
});

test("a rerun that changes an unruled choice raises the version; the same choice keeps it; a dropped one is superseded", () => {
  const index: DecisionIndex = new Map();
  admit(index, "a", "implement", [rec("t/a/one", "x"), rec("t/a/two", "x")]);
  admit(index, "a", "implement", [rec("t/a/one", "x")]);
  assert.equal(index.get("t/a/one")!.record.ref.version, "1");
  assert.equal(index.get("t/a/two")!.status, "superseded");
  const stored = admit(index, "a", "implement", [rec("t/a/one", "y")]);
  assert.equal(stored[0]!.ref.version, "2");
  admit(index, "a", "review", []);
  assert.equal(index.get("t/a/one")!.status, "in-force", "another step's batch does not supersede this step's decisions");
});

test("a node that never dispatched with the decision is downstream only by the graph", () => {
  const at = "2026-11-11T00:00:00Z";
  const task = { adapterId: "fake", id: "1" };
  const events: LedgerEventRecord[] = [
    { at, event: { kind: "decided", nodeKey: "a", stepId: "implement", decisions: [rec("t/a/one", "x")] } },
    { at, event: { kind: "dispatched", nodeKey: "b", stepId: "implement", task, inputs: { decisions: [{ kind: "decision", id: "t/a/one", version: "1" }] } } },
    { at, event: { kind: "dispatched", nodeKey: "d", stepId: "implement", task } },
    { at, event: { kind: "ruled", ruling: { ref: { kind: "ruling", id: "t/a/one#r1" }, decision: { kind: "decision", id: "t/a/one", version: "1" }, outcome: "overrule", replacementChoice: "y", reason: "r", effect: "this-decision", ruledBy: { kind: "actor", id: "human/x" }, ruledAt: at, via: "cli" } } },
  ];
  const done = (nodeKey: string): NodePipelineState => ({ nodeKey, stepId: null, round: 0, hops: 1, spend: {}, refs: {}, terminal: "done" });
  const states = new Map([["a", done("a")], ["b", done("b")], ["d", done("d")]]);
  const stale = staleNodes(foldDecisions(events).get("t/a/one")!, graph, events, states);
  assert.deepEqual(stale, { direct: ["a", "b"], downstream: ["d"] });
  states.delete("d");
  assert.deepEqual(staleNodes(foldDecisions(events).get("t/a/one")!, graph, events, states).downstream, [], "a node that never started is left alone");
});

test("the artifact parser reads a bare list, a fenced list, or a `decisions` key, and nothing else", () => {
  assert.deepEqual(parseDecisionArtifact("[]"), []);
  assert.equal(parseDecisionArtifact('Here they are:\n```json\n[{"key":"k"}]\n```')?.length, 1);
  assert.equal(parseDecisionArtifact('{"decisions":[{"key":"k"}]}')?.length, 1);
  assert.equal(parseDecisionArtifact("no json here"), null);
  const { dropped } = normalizeDecisions([{ key: "Bad Key" }], { engagement: "t", nodeKey: "a", role: "r", run: { kind: "run", id: "x" }, now: "n" });
  assert.match(dropped[0]!, /`key` must be a slug/);
});
