/**
 * The scorecard, from a ledger written by hand: every measure is counted from
 * events, so the events are the whole fixture. No controller, no model calls.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { LedgerEvent, LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import { formatMs, scorecard } from "./scorecard.js";

const T0 = Date.parse("2026-11-20T04:00:00Z");
/** An event `minute` minutes into the run. */
const at = (minute: number, event: LedgerEvent): LedgerEventRecord => ({ at: new Date(T0 + minute * 60_000).toISOString(), event });
const task = (id: string) => ({ adapterId: "fake", id });
const state = (nodeKey: string, over: Partial<NodePipelineState> = {}): NodePipelineState => ({ nodeKey, stepId: null, round: 0, hops: 0, spend: {}, refs: {}, ...over });

const dispatched = (minute: number, nodeKey: string, stepId: string, role: string, round = 0, generation = 0) =>
  at(minute, { kind: "dispatched", nodeKey, stepId, task: task(`${nodeKey}/${stepId}/${generation}/${round}`), role, model: role === "critic" ? "opus" : "sonnet", round, generation });
const exited = (minute: number, nodeKey: string, stepId: string, exit: "done" | "failed" | "blocked", usd: number) =>
  at(minute, { kind: "exited", nodeKey, stepId, exit, artifacts: [], spend: { usd } });

/**
 * Two slices of one storyline and one outside any:
 *  - `clean` goes straight through and is merged after a 10 minute wait;
 *  - `bumpy` fails its check, is sent back by the critic, is refused at the gate, reopened by a person, and merged;
 *  - `stuck` escalates on its first run.
 */
const events: LedgerEventRecord[] = [
  dispatched(0, "clean", "implement", "implementer"),
  exited(2, "clean", "implement", "done", 1),
  at(5, { kind: "check", nodeKey: "clean", stepId: "validate", pass: true, detail: "", ms: 180_000 }),
  dispatched(5, "clean", "critique", "critic"),
  exited(6, "clean", "critique", "done", 0.5),
  // A business transition is written as an exit; it is not a run.
  at(6, { kind: "exited", nodeKey: "clean", stepId: "business:awaiting-merge", exit: "handoff", artifacts: [] }),
  at(6, { kind: "gate-parked", nodeKey: "clean", stepId: "merge-gate" }),
  at(16, { kind: "gate-cleared", nodeKey: "clean", stepId: "merge-gate", evidence: [] }),

  dispatched(0, "bumpy", "implement", "implementer"),
  exited(1, "bumpy", "implement", "done", 1),
  at(3, { kind: "check", nodeKey: "bumpy", stepId: "validate", pass: false, detail: "FAILED x", ms: 120_000 }),
  dispatched(3, "bumpy", "implement", "implementer", 1),
  exited(4, "bumpy", "implement", "done", 0.75),
  at(6, { kind: "check", nodeKey: "bumpy", stepId: "validate", pass: true, detail: "", ms: 120_000 }),
  dispatched(6, "bumpy", "critique", "critic", 1),
  exited(8, "bumpy", "critique", "failed", 0.5),
  dispatched(8, "bumpy", "implement", "implementer", 2),
  exited(9, "bumpy", "implement", "done", 0.25),
  at(11, { kind: "check", nodeKey: "bumpy", stepId: "validate", pass: true, detail: "", ms: 120_000 }),
  dispatched(11, "bumpy", "critique", "critic", 2),
  exited(12, "bumpy", "critique", "done", 0.5),
  at(12, { kind: "gate-parked", nodeKey: "bumpy", stepId: "merge-gate" }),
  at(13, { kind: "gate-parked", nodeKey: "bumpy", stepId: "merge-gate" }), // a controller that resumed: the wait began at 12
  at(20, { kind: "gate-rejected", nodeKey: "bumpy", stepId: "merge-gate", summary: "wrong field" }),
  at(20, { kind: "escalated", nodeKey: "bumpy", summary: "gate refused" }),
  at(25, { kind: "reopened", nodeKey: "bumpy", summary: "rename the field", by: { kind: "actor", id: "human/mikey" } }),
  dispatched(25, "bumpy", "implement", "implementer", 0, 1),
  exited(26, "bumpy", "implement", "done", 1),
  at(28, { kind: "check", nodeKey: "bumpy", stepId: "validate", pass: true, detail: "", ms: 120_000 }),
  dispatched(28, "bumpy", "critique", "critic", 0, 1),
  exited(29, "bumpy", "critique", "done", 0.5),
  at(29, { kind: "gate-parked", nodeKey: "bumpy", stepId: "merge-gate" }),
  at(31, { kind: "gate-cleared", nodeKey: "bumpy", stepId: "merge-gate", evidence: [] }),
  // The controller reopening a node is not a person's act.
  at(32, { kind: "reopened", nodeKey: "bumpy", summary: "the base moved", by: { kind: "actor", id: "controller/c1" } }),

  dispatched(0, "stuck", "implement", "implementer"),
  exited(1, "stuck", "implement", "blocked", 0.4),
  at(1, { kind: "escalated", nodeKey: "stuck", summary: "spec contradicts the rules" }),
  at(1, { kind: "flaked", nodeKey: "stuck", stepId: "validate", command: "gradle test", tests: ["A.b"] }),
];

const card = scorecard({
  events,
  states: [
    state("clean", { terminal: "done" }),
    state("bumpy", { terminal: "done", generation: 1 }),
    state("stuck", { terminal: "escalated", stepId: "implement" }),
    state("already", { terminal: "done" }),
  ],
  nodes: [
    { key: "clean", group: "Stock the shed" },
    { key: "bumpy", group: "Stock the shed" },
    { key: "stuck" },
    { key: "already", group: "Stock the shed" },
    { key: "later" },
  ],
});
const node = (key: string) => card.nodes.find((n) => n.node === key)!;

test("scorecard: a node that went straight through is a first pass, and its time is split by what it waited on", () => {
  const clean = node("clean");
  assert.equal(clean.state, "done");
  assert.equal(clean.firstPass, true);
  assert.equal(clean.sentBack, 0);
  assert.equal(clean.usd, 1.5);
  assert.equal(clean.reworkUsd, 0);
  assert.equal(clean.leadMs, 16 * 60_000);
  assert.equal(clean.agentMs, 3 * 60_000);
  assert.equal(clean.checkMs, 180_000);
  assert.equal(clean.gateWaitMs, 10 * 60_000);
  assert.deepEqual(clean.touches, { gates: 1, rulings: 0, reopens: 0, rejects: 0, overrules: 0 });
});

test("scorecard: loop-backs are counted over every generation, and spend after the first pass is rework", () => {
  const bumpy = node("bumpy");
  assert.equal(bumpy.firstPass, false);
  assert.equal(bumpy.sentBack, 2, "two loop-backs in the first generation, none in the second");
  assert.equal(bumpy.reruns, 1);
  assert.deepEqual(bumpy.notDoneBy, { validate: 1, critique: 1 });
  assert.equal(bumpy.runs, 7);
  assert.equal(bumpy.runsNotDone, 1);
  assert.equal(bumpy.usd, 4.5);
  assert.equal(bumpy.reworkUsd, 3.5, "everything but the first implementer run");
  assert.equal(bumpy.gateWaitMs, 10 * 60_000, "8 minutes to the refusal, counted from the first parking, and 2 to the merge");
  assert.deepEqual(bumpy.touches, { gates: 1, rulings: 0, reopens: 1, rejects: 1, overrules: 0 });
  assert.equal(bumpy.escalations, 1);
});

test("scorecard: a node finished before the engagement ran is adopted, and one not yet reached has not started", () => {
  assert.equal(node("already").state, "adopted");
  assert.equal(node("already").firstPass, null);
  assert.equal(node("later").state, "not started");
  assert.equal(node("stuck").state, "escalated");
  assert.equal(node("stuck").flakes, 1);
});

test("scorecard: measures add up by group and in total", () => {
  const shed = card.groups.find((g) => g.name === "Stock the shed")!;
  assert.equal(shed.nodes, 3);
  assert.equal(shed.done, 2, "the adopted node is not work this engagement did");
  assert.equal(shed.firstPassRate, 0.5);
  assert.equal(shed.usd, 6);
  assert.equal(shed.usdPerDone, 3);
  assert.equal(shed.reworkUsd, 3.5);
  assert.equal(shed.medianLeadMs, 23.5 * 60_000, "between 16 and 31 minutes");
  assert.equal(shed.plannedTouches, 2);
  assert.equal(shed.unplannedTouches, 2);
  assert.equal(shed.nodesPerAssessment, 1, "two nodes done, two gates cleared");
  const none = card.groups.find((g) => g.name === "(no group)")!;
  assert.equal(none.nodes, 2);
  assert.equal(none.firstPassRate, null, "no node done is not a rate of zero");
  assert.equal(none.nodesPerAssessment, null);
  assert.equal(card.total.nodes, 5);
  assert.equal(card.total.escalated, 1);
  assert.equal(card.total.usd, 6.4);
  assert.equal(card.total.escalations, 2);
  assert.equal(card.total.flakes, 1);
});

test("scorecard: cost per role, dearest first", () => {
  assert.deepEqual(
    card.roles.map((r) => [r.role, r.model, r.runs, r.notDone, r.usd]),
    [
      ["implementer", "sonnet", 6, 1, 4.4],
      ["critic", "opus", 4, 1, 2],
    ],
  );
  assert.equal(card.roles[1]!.meanMs, Math.round(((1 + 2 + 1 + 1) * 60_000) / 4));
});

test("scorecard: rulings count for the node that made the decision; a gate the controller clears is nobody's act", () => {
  const decision = (key: string, wrongIf?: string) => ({
    ...(wrongIf ? { wrongIf } : {}),
    ref: { kind: "decision" as const, id: `eng/shape/${key}`, version: "1" },
    key,
    class: "naming",
    question: "q",
    options: [{ id: "a", text: "a" }, { id: "b", text: "b" }],
    choice: "a",
    basis: [{ cite: "doc.md:1" }],
    confidence: "medium" as const,
    reversibility: "cheap" as const,
    scope: "node" as const,
    madeBy: { role: "shaper" },
  });
  const ruling = (id: string, outcome: "confirm" | "overrule", via: "cli" | "standing-rule" = "cli") => ({
    ref: { kind: "ruling" as const, id: `r-${id}-${outcome}-${via}` },
    decision: { kind: "decision" as const, id: `eng/shape/${id}`, version: "1" },
    outcome,
    ...(outcome === "overrule" ? { replacementChoice: "b", reason: "b is the house style" } : {}),
    effect: "this-decision" as const,
    ruledBy: { kind: "actor" as const, id: "human/mikey" },
    ruledAt: new Date(T0).toISOString(),
    via,
  });
  const c = scorecard({
    events: [
      at(0, { kind: "decided", nodeKey: "shape", stepId: "shape", decisions: [decision("one", "Staff have to read an id aloud."), decision("two"), decision("three")] } as unknown as LedgerEvent),
      at(1, { kind: "ruled", ruling: ruling("one", "confirm") } as unknown as LedgerEvent),
      at(2, { kind: "ruled", ruling: ruling("two", "overrule") } as unknown as LedgerEvent),
      at(3, { kind: "ruled", ruling: ruling("three", "confirm", "standing-rule") } as unknown as LedgerEvent),
      at(4, { kind: "reopened", nodeKey: "shape", summary: "ruling session of 1: b is the house style" }),
      at(5, { kind: "gate-parked", nodeKey: "shape", stepId: "ruled" }),
      at(6, { kind: "gate-cleared", nodeKey: "shape", stepId: "ruled", evidence: [] }),
    ],
    states: [state("shape")],
    nodes: [{ key: "shape" }],
    selfClearingGates: new Set(["ruled"]),
  });
  assert.deepEqual(c.nodes[0]!.touches, { gates: 0, rulings: 1, reopens: 0, rejects: 0, overrules: 1 });
  assert.deepEqual(c.groups, [], "no node has a group, so there is nothing to add up by");
  assert.equal(c.decisions.ruled, 2);
  assert.equal(c.decisions.overruleRate, 0.5);
  assert.equal(c.decisions.noWrongIf, 2, "a decision that does not say what would prove it wrong is counted, and kept");
});

test("scorecard: a ledger whose checks carry no duration says so, and does not say zero", () => {
  const c = scorecard({
    events: [at(0, { kind: "check", nodeKey: "n", stepId: "validate", pass: true, detail: "" })],
    states: [state("n")],
    nodes: [{ key: "n" }],
  });
  assert.equal(c.nodes[0]!.checkMs, null);
  assert.equal(c.total.checkMs, null);
});

test("formatMs", () => {
  assert.equal(formatMs(null), "n/a");
  assert.equal(formatMs(41_000), "41s");
  assert.equal(formatMs(17 * 60_000), "17m");
  assert.equal(formatMs(156 * 60_000), "2h 36m");
});

test("scorecard: what checks measured is kept per node at its latest value and summed up by name", () => {
  const check = (minute: number, nodeKey: string, measures: Record<string, number>) => at(minute, { kind: "check", nodeKey, stepId: "probe", pass: true, detail: "", measures });
  const c = scorecard({
    events: [check(1, "a", { strength: 50, survived: 4 }), check(5, "a", { strength: 90, survived: 1 }), check(2, "b", { strength: 70, survived: 3 })],
    states: [state("a"), state("b"), state("c")],
    nodes: [{ key: "a" }, { key: "b" }, { key: "c" }],
  });
  assert.deepEqual(c.nodes.map((n) => n.measures), [{ "probe.strength": 90, "probe.survived": 1 }, { "probe.strength": 70, "probe.survived": 3 }, {}]);
  assert.deepEqual(c.measures, [
    { measure: "probe.strength", nodes: 2, mean: 80, min: 70, max: 90, lowest: "b" },
    { measure: "probe.survived", nodes: 2, mean: 2, min: 1, max: 3, lowest: "a" },
  ]);
  assert.deepEqual(card.measures, [], "an engagement whose checks measure nothing has no table");
});

test("scorecard: a gate the forge refused is not a person's act; one a person refused is", () => {
  const t0 = Date.parse("2027-01-01T00:00:00.000Z");
  const rec = (minute: number, event: LedgerEvent): LedgerEventRecord => ({ at: new Date(t0 + minute * 60_000).toISOString(), event });
  const parked = (m: number) => rec(m, { kind: "gate-parked", nodeKey: "n", stepId: "merge" });
  const c = scorecard({
    events: [
      parked(0),
      rec(5, { kind: "gate-rejected", nodeKey: "n", stepId: "merge", summary: "test failed on aaaaaaaaaaaa", by: { kind: "actor", id: "controller/c1" }, evidence: [] }),
      parked(10),
      rec(12, { kind: "gate-rejected", nodeKey: "n", stepId: "merge", summary: "not this", by: { kind: "actor", id: "human/operator" } }),
      parked(20),
      rec(21, { kind: "gate-rejected", nodeKey: "n", stepId: "merge", summary: "from a ledger older than `by`" }),
    ],
    states: [],
    nodes: [{ key: "n" }],
  });
  assert.equal(c.nodes[0]!.touches.rejects, 2);
  assert.equal(c.nodes[0]!.gateWaitMs, 8 * 60_000, "the wait at the gate is counted whoever ended it");
});
