/** The ledger as the formal model reads it: a projection, tested as one. */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { LedgerEvent, LedgerEventRecord } from "../contracts/ledger.js";
import type { EngagementSpec } from "./spec.js";
import { traceConfig, traceModule, traceOf } from "./trace.js";

const spec = {
  name: "t",
  work: { provider: "fake", config: {} },
  roles: {},
  scheduling: { maxConcurrent: 2 },
  pipeline: {
    entry: "implement",
    guards: { maxRounds: 2, maxHops: 9 },
    steps: [
      { id: "implement", kind: "agent", role: "i", contractRef: "r.md", produces: ["report"], on: { done: "review", failed: "escalate" } },
      { id: "review", kind: "agent", role: "r", contractRef: "r.md", produces: ["findings"], parallelWith: ["critique"], on: { done: "merge", failed: "implement" } },
      { id: "critique", kind: "agent", role: "c", contractRef: "r.md", produces: ["findings"], parallelWith: ["review"], on: { done: "merge", failed: "implement" } },
      { id: "merge", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "git-merged", candidateRef: "branch", verdicts: ["merged"] }, whenBaseMoves: { recheck: ["publish-dry"], conflicts: "implement" }, on: { done: "publish" } },
      { id: "publish-dry", kind: "check", run: [["true"]], on: { done: "merge", failed: "implement" } },
      { id: "publish", kind: "check", run: [["true"]], irreversible: true, on: { done: "node-done", failed: "escalate" } },
    ],
  },
} as unknown as EngagementSpec;

let minute = 0;
const at = (event: LedgerEvent): LedgerEventRecord => ({ at: `2026-11-20T04:${String(minute++).padStart(2, "0")}:00.000Z`, event });
const graph = (nodes: Array<[string, string[]]>): LedgerEvent => ({ kind: "graph-derived", derivedFrom: { id: "fake", version: "0" }, hash: "h", nodes: nodes.map(([key, dependsOn]) => ({ key, dependsOn })) });
const configured = (hash: string): LedgerEvent => ({ kind: "configured", hash, roles: [], steps: [] });
const task = { adapterId: "fake", id: "1" };

test("traceOf: the pipeline as the model's constants, with the routes the controller takes when the spec names none", () => {
  const t = traceOf(spec, []);
  assert.deepEqual(t.steps, ["implement", "review", "critique", "merge", "publish-dry", "publish"]);
  assert.deepEqual(t.on["implement"], { done: "review", handoff: "escalate", blocked: "escalate", failed: "escalate" });
  assert.deepEqual(t.on["merge"], { done: "publish", handoff: "escalate", blocked: "escalate", failed: "escalate" }, "a gate refused with no route stops for a person");
  assert.deepEqual([t.group["review"], t.group["critique"], t.group["implement"]], [["review", "critique"], ["review", "critique"], ["implement"]]);
  assert.deepEqual(t.irreversible, ["publish"]);
  assert.deepEqual(t.baseMoves["merge"], { recheck: ["publish-dry"], conflicts: ["implement"] });
  assert.deepEqual(t.baseMoves["implement"], { recheck: [], conflicts: [] });
  assert.deepEqual([t.entry, t.maxRounds, t.maxHops, t.maxConcurrent], ["implement", 2, 9, 2]);
});

test("traceOf: the events about a node's way through the pipeline, under the model's names; the rest is left out", () => {
  minute = 0;
  const t = traceOf(spec, [
    at(graph([["a", []], ["b", ["a"]]])),
    at(configured("1")),
    at({ kind: "exited", nodeKey: "a", stepId: "business:in-progress", exit: "handoff", artifacts: [] }),
    at({ kind: "dispatched", nodeKey: "a", stepId: "implement", task }),
    at({ kind: "decided", nodeKey: "a", stepId: "implement", decisions: [] }),
    at({ kind: "exited", nodeKey: "a", stepId: "implement", exit: "done", artifacts: [] }),
    at({ kind: "check", nodeKey: "a", stepId: "publish-dry", pass: false, detail: "" }),
    at({ kind: "gate-parked", nodeKey: "a", stepId: "merge" }),
    at({ kind: "reopened", nodeKey: "a", summary: "base moved", stepId: "publish-dry", by: { kind: "actor", id: "controller/x" } }),
    at({ kind: "reopened", nodeKey: "a", summary: "again", stepId: "implement", by: { kind: "actor", id: "human/sam" } }),
    at({ kind: "reopened", nodeKey: "a", summary: "from the top" }),
    at({ kind: "exited", nodeKey: "b", stepId: "adopt:merged", exit: "done", artifacts: [] }),
    at({ kind: "guard-exceeded", nodeKey: "a", exceeded: { guard: "maxHops", limit: 9, actual: 10, nodeKey: "a" } }),
    at({ kind: "escalated", nodeKey: "a", summary: "stopped" }),
  ]);
  assert.deepEqual(
    t.events.map((e) => [e.seq, e.k, e.n, e.s, e.x]),
    [
      [1, "graph", "-", "-", "-"],
      [4, "dispatched", "a", "implement", "-"],
      [6, "exited", "a", "implement", "done"],
      [7, "check", "a", "publish-dry", "failed"],
      [8, "gate-parked", "a", "merge", "-"],
      [9, "put-back", "a", "publish-dry", "controller"],
      [10, "put-back", "a", "implement", "human"],
      [11, "reopened", "a", "-", "-"],
      [12, "adopted", "b", "-", "-"],
      [13, "guard-exceeded", "a", "-", "-"],
      [14, "escalated", "a", "-", "-"],
    ],
  );
  assert.deepEqual(t.events[0]!.deps, { a: [], b: ["a"] });
  assert.deepEqual(t.nodes, ["a", "b"]);
  assert.equal(t.respec, undefined);
  assert.deepEqual(t.foreign, []);
});

test("traceOf: a pipeline changed part-way begins the trace at the change, and the nodes then in flight are not followed", () => {
  minute = 0;
  const t = traceOf(spec, [
    at(graph([["a", []], ["b", []], ["c", []]])),
    at(configured("1")),
    at({ kind: "dispatched", nodeKey: "a", stepId: "walk", task }),
    at({ kind: "decided", nodeKey: "c", stepId: "walk", decisions: [] }),
    at(configured("2")),
    at({ kind: "exited", nodeKey: "a", stepId: "walk", exit: "done", artifacts: [] }),
    at({ kind: "dispatched", nodeKey: "b", stepId: "implement", task }),
  ]);
  assert.deepEqual(t.respec, { seq: 5, at: "2026-11-20T04:04:00.000Z", unfollowed: ["a"] }, "c had only a decision on record: it had not moved");
  assert.deepEqual(t.events.map((e) => [e.seq, e.k, e.n]), [[1, "graph", "-"], [5, "lost", "a"], [6, "exited", "a"], [7, "dispatched", "b"]]);
  assert.deepEqual(t.foreign, [{ seq: 6, step: "walk" }], "a step the pipeline no longer has is named");
});

test("traceModule: a TLA+ module TLC can read, with the events in order and the plan as a function", () => {
  minute = 0;
  const t = traceOf(spec, [at(graph([["a", []], ["b", ["a"]]])), at({ kind: "dispatched", nodeKey: "a", stepId: "implement", task })]);
  const tla = traceModule(t);
  assert.match(tla, /^---- MODULE TraceRun ----\n/);
  assert.match(tla, /EXTENDS NodeTrace, TLC/);
  assert.match(tla, /T_Steps == <<"implement", "review", "critique", "merge", "publish-dry", "publish">>/);
  assert.match(tla, /"merge" :> \[done \|-> "publish", handoff \|-> "escalate", blocked \|-> "escalate", failed \|-> "escalate"\]/);
  assert.match(tla, /g \|-> \("a" :> \{\} @@ "b" :> \{"a"\}\)\],\n {2}\[k \|-> "dispatched", n \|-> "a", s \|-> "implement", x \|-> "-", g \|-> <<>>\]\n>>/);
  assert.match(tla, /\n====\n$/);
  const cfg = traceConfig(["TypeOK", "BoundedRounds"]);
  assert.match(cfg, /SPECIFICATION TSpec/);
  assert.match(cfg, / {4}Trace <- T_Trace\nINVARIANTS TypeOK BoundedRounds\nCHECK_DEADLOCK TRUE/);
});

test("traceOf: a gate refused says who refused it, and the gates a fact may refuse are a constant of the model", () => {
  const refusing = structuredClone(spec) as EngagementSpec;
  const merge = refusing.pipeline.steps.find((s) => s.id === "merge")!;
  if (merge.kind === "human") merge.acceptance = { observer: "pr-merged", candidateRef: "pr", verdicts: ["merged"], failedOn: { checks: "all" } };
  const t = traceOf(refusing, [
    at(graph([["a", []]])),
    at({ kind: "gate-rejected", nodeKey: "a", stepId: "merge", summary: "checks failed", by: { kind: "actor", id: "controller/c1" }, evidence: [] }),
    at({ kind: "gate-rejected", nodeKey: "a", stepId: "merge", summary: "no", by: { kind: "actor", id: "human/operator" } }),
    at({ kind: "gate-rejected", nodeKey: "a", stepId: "merge", summary: "written before `by` existed" }),
  ]);
  assert.deepEqual(t.events.slice(1).map((e) => [e.k, e.x]), [["gate-rejected", "controller"], ["gate-rejected", "human"], ["gate-rejected", "human"]]);
  assert.deepEqual(t.refusable, ["merge"]);
  assert.deepEqual(traceOf(spec, []).refusable, [], "a gate that does not set failedOn is refused by a person only");
  assert.match(traceModule(t), /T_Refusable == \{"merge"\}/);
  assert.match(traceConfig(["TypeOK"]), /Refusable <- T_Refusable/);
});
