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

import type { Adapter, AdapterGuarantees, TaskRef, TaskRequest, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { WorkGraph } from "../contracts/core.js";
import type { DecisionRecord } from "../contracts/decision.js";
import type { Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState, UpstreamSource } from "../contracts/ledger.js";
import type { Provider } from "../contracts/provider.js";
import { Controller } from "./controller.js";
import { admit, classRates, foldDecisions, foldPrecedents, normalizeDecisions, parseDecisionArtifact, staleNodes, type DecisionIndex } from "./decisions.js";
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
const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };

class DecidingAdapter implements Adapter {
  requests: TaskRequest[] = [];
  cancelled: string[] = [];
  guarantees: AdapterGuarantees = HARNESS;
  /** While set, new tasks report `running` until their id is removed from `held`. */
  hold = false;
  held = new Set<string>();
  /** node key → the text of its `decision` artifact. */
  decisionText = new Map<string, string>();
  constructor(private readonly dir: string) {}
  info() {
    // A stand-in for a harness whose stops are scripted: it declares them all.
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const], guarantees: this.guarantees };
  }
  async provisionWorkspace(nodeKey: string): Promise<WorkspaceRef> {
    return { id: nodeKey, kind: "worktree", location: `/ws/${nodeKey}` };
  }
  async releaseWorkspace() {}
  async createTask(request: TaskRequest): Promise<TaskRef> {
    this.requests.push(request);
    const id = String(this.requests.length);
    if (this.hold) this.held.add(id);
    return { adapterId: "fake", id };
  }
  async status(ref: TaskRef): Promise<TaskStatus> {
    if (this.held.has(ref.id)) return { state: "running" };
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
    this.held.delete(ref.id);
  }
  /** path → text, for a workspace that has files: what `cat` of a cited file gives. */
  files = new Map<string, string>();
  async exec(_ws: WorkspaceRef, command: string[]) {
    if (command[0] === "cat" && this.files.size) {
      const text = this.files.get(command.at(-1)!);
      return { exitCode: text === undefined ? 1 : 0, stdout: text ?? "", stderr: "", durationMs: 0 };
    }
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

async function setup(s: EngagementSpec = spec(), upstream?: UpstreamSource[]) {
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-decisions-")));
  const ledger = new MemLedger();
  const controller = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {}, ...(upstream ? { upstream } : {}) });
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
  assert.deepEqual(inputsOf("d"), [[]], "d depends on b, not on a: by default only direct dependencies hand decisions over");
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
  await assert.rejects(controller.rule("t/a/missing", { outcome: "confirm" }), /no such decision/);

  const res = await controller.rule(ID, { outcome: "confirm-with-exception", reason: "fine, except for legacy imports" });
  assert.deepEqual(res.reopened, []);
  assert.equal(ledger.of("reopened").length, 0);
  const queue = await controller.decisions();
  assert.deepEqual(queue.map((d) => [d.record.ref.id, d.status, d.consumers]), [[ID, "confirmed", 1]]);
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

test("a rerun that changes an unruled choice raises the version; the same choice keeps it; only a withdrawn one is superseded", () => {
  const index: DecisionIndex = new Map();
  admit(index, "a", "implement", [rec("t/a/one", "x"), rec("t/a/two", "x"), rec("t/a/three", "x")]);
  admit(index, "a", "implement", [rec("t/a/one", "x")], ["t/a/three"]);
  assert.equal(index.get("t/a/one")!.record.ref.version, "1");
  assert.equal(index.get("t/a/two")!.status, "in-force", "not named again, not withdrawn: its choice is still in the work and still needs a ruling");
  assert.equal(index.get("t/a/three")!.status, "superseded");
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

// ----- precedent -----

test("a standing rule and a class-wide ruling are handed to every later dispatch, rules first", async () => {
  const { adapter, ledger, controller, settle } = await setup(spec(["naming", "actor"]));
  adapter.decisionText.set("a", idFormat("uuid"));
  await assert.rejects(controller.addStandingRule({ class: "vibes", statement: "x" }), /not one of the engagement's decision classes/);
  const rule = await controller.addStandingRule({ class: "actor", statement: "Every neighbour command is refused unless it comes from the signed-in neighbour it names.", by: "mk" });
  assert.equal(rule.ref.id, "t/actor/1");

  // Tick until a is done and nothing downstream has started, then rule class-wide with the human's own option.
  for (let i = 0; i < 3; i++) await controller.tick();
  assert.equal(ledger.nodes.get("a")?.terminal, "done");
  const aFacts = adapter.for("a")[0]!.context.facts;
  assert.deepEqual((JSON.parse(aFacts["precedentsInForce"]!) as Array<{ id: string }>).map((p) => p.id), ["t/actor/1"]);
  assert.deepEqual(adapter.for("a")[0]!.inputs, { decisions: [], precedents: [{ kind: "rule", id: "t/actor/1" }] });

  const res = await controller.rule(ID, { outcome: "overrule", replacementText: "Sequential numbers with a prefix", reason: "people read them aloud", effect: "class-in-scope" });
  assert.equal(res.ruling.replacementChoice, "human-1");
  assert.deepEqual(res.ruling.replacementOption, { id: "human-1", text: "Sequential numbers with a prefix" });
  await settle();

  const now = foldDecisions(ledger.events).get(ID)!;
  assert.deepEqual([now.record.choice, now.record.options.map((o) => o.id)], ["human-1", ["uuid", "slug", "human-1"]]);
  const handed = JSON.parse(adapter.for("d").at(-1)!.context.facts["precedentsInForce"]!) as Array<{ id: string; authority: string; statement: string }>;
  assert.deepEqual(handed.map((p) => [p.id, p.authority]), [["t/actor/1", "standing"], [`${ID}#case`, "case"]]);
  assert.match(handed[1]!.statement, /a person ruled: Sequential numbers with a prefix\. Reason: people read them aloud/);
  assert.deepEqual(adapter.for("d").at(-1)!.inputs?.precedents, [{ kind: "rule", id: "t/actor/1" }, { kind: "rule", id: `${ID}#case` }]);
  assert.equal(adapter.for("c").length, 1, "c ran before the ruling and never consumed the decision, so it is not redone");

  // A second overrule before the node reruns adds to the feedback instead of replacing it.
  await controller.rule(ID, { outcome: "overrule", replacementChoice: "slug", reason: "first" });
  await controller.rule(ID, { outcome: "overrule", replacementChoice: "uuid", reason: "second thoughts" });
  const fb = ledger.nodes.get("a")!.refs["lastCheckFailure"]!;
  assert.match(fb, /Reason: first\./);
  assert.match(fb, /Reason: second thoughts\./);

  await controller.retireRule("t/actor/1", "sign-in moved to the gateway");
  assert.deepEqual((await controller.precedents()).precedents.map((p) => p.ref.id), [`${ID}#case`]);
  await assert.rejects(controller.retireRule("t/actor/1", "again"), /no standing rule/);
});

test("the overrule rate is counted per class from the latest ruling, and exceptions are not overrules", () => {
  const at = "2026-11-11T00:00:00Z";
  const named = (id: string, cls: string): DecisionRecord => ({ ...rec(id, "x"), class: cls });
  const ruled = (id: string, n: number, outcome: "confirm" | "overrule" | "confirm-with-exception"): LedgerEventRecord => ({
    at,
    event: { kind: "ruled", ruling: { ref: { kind: "ruling", id: `${id}#r${n}` }, decision: { kind: "decision", id }, outcome, ...(outcome === "overrule" ? { replacementChoice: "y" } : { reason: "r" }), effect: "this-decision", ruledBy: { kind: "actor", id: "human/x" }, ruledAt: at, via: "cli" } },
  });
  const events: LedgerEventRecord[] = [
    { at, event: { kind: "decided", nodeKey: "a", stepId: "implement", decisions: [named("t/a/1", "naming"), named("t/a/2", "naming"), named("t/a/3", "naming"), named("t/a/4", "actor"), named("t/a/5", "actor")] } },
    ruled("t/a/1", 1, "confirm"),
    ruled("t/a/2", 1, "overrule"),
    ruled("t/a/3", 1, "confirm-with-exception"),
    ruled("t/a/4", 1, "overrule"),
    ruled("t/a/4", 2, "confirm"),
  ];
  const rates = classRates(foldDecisions(events));
  assert.deepEqual(rates, [
    { class: "naming", decisions: 3, unruled: 0, confirm: 1, exception: 1, overrule: 1, byRule: 0, overruleRate: 1 / 3 },
    { class: "actor", decisions: 2, unruled: 1, confirm: 1, exception: 0, overrule: 0, byRule: 0, overruleRate: 0 },
  ]);
  assert.deepEqual(foldPrecedents(events), [], "rulings on one decision only are not precedent");
});

// ----- the four fixes from the replay -----

const two = (firstChoice: string) =>
  JSON.stringify([
    ...(JSON.parse(idFormat(firstChoice)) as unknown[]),
    { key: "id-prefix", class: "naming", question: "Do ids carry a prefix?", options: [{ id: "yes", text: "Prefixed" }, { id: "no", text: "Bare" }], choice: "no", basis: ["a.md:2"], confidence: "low", reversibility: "cheap" },
  ]);

test("a review session is applied as one batch: each node goes back once and hears every ruling", async () => {
  const { adapter, ledger, controller, settle } = await setup();
  adapter.decisionText.set("a", two("uuid"));
  adapter.decisionText.set("c", JSON.stringify([{ key: "c-thing", class: "naming", question: "c?", options: [{ id: "p", text: "P" }, { id: "q", text: "Q" }], choice: "p", basis: ["c.md:1"], confidence: "high", reversibility: "cheap" }]));
  await settle();

  // One bad line refuses the whole session and writes nothing.
  await assert.rejects(
    controller.ruleMany([{ decision: ID, outcome: "overrule", replacementChoice: "slug", reason: "emails" }, { decision: "t/a/id-prefix", outcome: "overrule" }]),
    /t\/a\/id-prefix: overrule needs a reason/,
  );
  assert.equal(ledger.of("ruled").length, 0);

  const res = await controller.ruleMany([
    { decision: ID, outcome: "overrule", replacementChoice: "slug", reason: "emails" },
    { decision: "t/a/id-prefix", outcome: "overrule", replacementChoice: "yes", reason: "support asks for it" },
    { decision: "t/c/c-thing", outcome: "confirm" },
  ]);
  assert.deepEqual([res.direct, res.downstream], [["a", "b"], ["d"]]);
  assert.equal(ledger.of("ruled").length, 3);
  assert.deepEqual(ledger.of("reopened").map((e) => e.nodeKey), ["a", "b", "d"], "one reopen per node, not one per ruling");
  assert.equal(ledger.nodes.get("a")?.generation, 1);
  assert.equal(ledger.nodes.get("c")?.terminal, "done", "c's decision was confirmed; c stays done");
  const fb = ledger.nodes.get("a")!.refs["lastCheckFailure"]!;
  assert.match(fb, /Reason: emails\./);
  assert.match(fb, /Reason: support asks for it\./);
  assert.equal(fb.match(/Redo the work/g)?.length, 1);
});

test("a rerun is shown its own earlier decisions with their keys, and reusing a key does not make a second decision", async () => {
  const { adapter, ledger, controller, settle } = await setup();
  adapter.decisionText.set("a", two("uuid"));
  await settle();
  await controller.rule(ID, { outcome: "overrule", replacementChoice: "slug", reason: "emails" });
  adapter.decisionText.set("a", two("uuid").replace('"choice":"no"', '"choice":"yes"'));
  await settle();
  const shown = JSON.parse(adapter.for("a").at(-1)!.context.facts["decisionsInForce"]!) as Array<{ id: string; yours?: boolean; key?: string }>;
  assert.deepEqual(shown.map((d) => [d.key, d.yours]), [["id-format", true], ["id-prefix", true]]);
  const bShown = JSON.parse(adapter.for("b").at(-1)!.context.facts["decisionsInForce"]!) as Array<{ yours?: boolean }>;
  assert.ok(bShown.every((d) => d.yours === undefined), "another node's decisions are not marked as yours");
  const index = foldDecisions(ledger.events);
  assert.equal(index.size, 2, "same keys, so still two decisions");
  assert.deepEqual([index.get("t/a/id-prefix")!.record.choice, index.get("t/a/id-prefix")!.record.ref.version], ["yes", "2"]);
});

test("a decision that applies a standing rule is filed under it and stays out of the queue and the rate", async () => {
  const { adapter, ledger, controller, settle } = await setup(spec(["naming", "actor"]));
  const rule = await controller.addStandingRule({ class: "actor", statement: "Only the shed manager may do manager things." });
  const d = (key: string, cls: string, applies?: string) => ({ key, class: cls, question: `${key}?`, options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }], choice: "x", basis: ["a.md:1"], confidence: "high", reversibility: "cheap", ...(applies ? { applies } : {}) });
  adapter.decisionText.set("a", JSON.stringify([d("guard", "actor", rule.ref.id), d("wrong-class", "naming", rule.ref.id), d("no-such-rule", "actor", "t/actor/99"), d("plain", "naming")]));
  await settle();

  const queue = await controller.decisions();
  assert.deepEqual(queue.filter((q) => q.status === "in-force").map((q) => q.record.ref.id).sort(), ["t/a/no-such-rule", "t/a/plain", "t/a/wrong-class"]);
  const guard = queue.find((q) => q.record.ref.id === "t/a/guard")!;
  assert.deepEqual([guard.status, guard.rulings[0]!.via, guard.rulings[0]!.ruledBy.id], ["confirmed", "standing-rule", "rule/t/actor/1"]);
  const notes = ledger.of("decided").find((e) => e.nodeKey === "a")!.dropped!;
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /wrong-class: `applies` names no standing rule in force for class "naming"/);

  const actor = (await controller.precedents()).rates.find((r) => r.class === "actor")!;
  assert.deepEqual([actor.decisions, actor.byRule, actor.unruled, actor.overruleRate], [2, 1, 1, null], "filed under a rule is not a ruling by a person");
  // A person can still open it and overrule it; then it counts.
  await controller.rule("t/a/guard", { outcome: "overrule", replacementChoice: "y", reason: "the rule does not cover this" });
  const after = (await controller.precedents()).rates.find((r) => r.class === "actor")!;
  assert.deepEqual([after.byRule, after.overrule, after.overruleRate], [0, 1, 1]);
});

test("handover: upstream hands a node everything behind it; the default is direct dependencies", async () => {
  const far = await setup({ ...spec(), decisions: { handover: "upstream" } });
  far.adapter.decisionText.set("a", idFormat("uuid"));
  await far.settle();
  assert.deepEqual(far.adapter.for("d")[0]!.inputs?.decisions, [{ kind: "decision", id: ID, version: "1" }]);
  const near = await setup();
  near.adapter.decisionText.set("a", JSON.stringify([{ ...(JSON.parse(idFormat("uuid")) as Array<Record<string, unknown>>)[0], scope: "engagement" }]));
  await near.settle();
  assert.deepEqual(near.adapter.for("d")[0]!.inputs?.decisions, [{ kind: "decision", id: ID, version: "1" }], "an engagement-wide decision reaches every node");
  assert.deepEqual(near.adapter.for("c")[0]!.inputs, undefined, "c was dispatched before a decided anything");
});

test("a rerun that restates nothing keeps its earlier decisions in the queue; a withdrawal removes one", async () => {
  const { adapter, ledger, controller, settle } = await setup();
  adapter.decisionText.set("a", two("uuid"));
  await settle();
  await controller.rule(ID, { outcome: "overrule", replacementChoice: "slug", reason: "emails" });
  adapter.decisionText.set("a", "[]"); // the rerun revises its work and records nothing new
  await settle();
  const waiting = async () => (await controller.decisions()).filter((d) => d.status === "in-force").map((d) => d.record.ref.id);
  assert.deepEqual(await waiting(), ["t/a/id-prefix"], "the unruled decision is still awaiting a ruling");

  await controller.rule(ID, { outcome: "overrule", replacementChoice: "uuid", reason: "changed my mind" });
  adapter.decisionText.set("a", JSON.stringify([{ key: "id-prefix", withdrawn: true }, { key: "id-format", withdrawn: true }]));
  await settle();
  assert.deepEqual(await waiting(), []);
  const index = foldDecisions(ledger.events);
  assert.equal(index.get("t/a/id-prefix")!.status, "superseded");
  assert.equal(index.get(ID)!.status, "overruled", "a decision a person ruled on cannot be withdrawn by an agent");
  assert.deepEqual(ledger.of("decided").filter((e) => e.nodeKey === "a").at(-1)!.withdrawn, ["t/a/id-prefix"]);
});

test("a decision whose node has left the plan is marked orphaned", async () => {
  const { adapter, ledger, settle } = await setup();
  adapter.decisionText.set("a", idFormat("uuid"));
  adapter.decisionText.set("c", idFormat("uuid").replace("id-format", "c-format"));
  await settle();
  const smaller: Provider<unknown> = { ...provider, deriveGraph: async () => ({ ...graph, nodes: graph.nodes.filter((n) => n.key !== "c") }) };
  const later = new Controller(spec(), { provider: smaller, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  assert.deepEqual((await later.decisions()).map((d) => [d.record.ref.id, d.orphaned]).sort(), [["t/a/id-format", false], ["t/c/c-format", true]]);
});

// ----- staging: an engagement that builds on an earlier one -----

/** The earlier engagement `m` (same graph), and how a later one reads it. */
async function earlier() {
  const m = await setup({ ...spec(), name: "m" });
  const live = ["a", "b", "c", "d"];
  const source = (decisions: UpstreamSource["decisions"] = "same-node", wait: UpstreamSource["wait"] = "settled"): UpstreamSource => ({
    engagement: "m",
    decisions,
    wait,
    load: async () => ({ events: [...m.ledger.events], nodes: [...m.ledger.nodes.values()].map((n) => structuredClone(n)), liveNodes: live }),
  });
  return { m, source, live };
}
const MID = "m/a/id-format";
const handedTo = (adapter: DecidingAdapter, node: string) =>
  (JSON.parse(adapter.for(node).at(-1)!.context.facts["decisionsInForce"] ?? "[]") as Array<{ id: string; choice: string; status: string }>).map((h) => [h.id, h.choice, h.status]);

test("staging: a later engagement is handed the earlier one's decisions and rulings from its ledger", async () => {
  const { m, source } = await earlier();
  m.adapter.decisionText.set("a", idFormat("uuid"));
  await m.settle();
  await m.controller.rule(MID, { outcome: "confirm", by: "mk" });

  // same-node: the node with the same key, and nobody else.
  const t = await setup(spec(), [source()]);
  await t.settle();
  assert.deepEqual(handedTo(t.adapter, "a"), [[MID, "uuid", "confirmed"]]);
  assert.deepEqual(handedTo(t.adapter, "c"), []);
  assert.deepEqual(t.ledger.of("dispatched").find((e) => e.nodeKey === "a")?.inputs?.decisions, [{ kind: "decision", id: MID, version: "1" }]);

  // all: every node.
  const all = await setup(spec(), [source("all")]);
  await all.settle();
  assert.deepEqual(handedTo(all.adapter, "c"), [[MID, "uuid", "confirmed"]]);

  // A decision whose node has left the earlier plan is not handed on.
  const gone = await earlier();
  gone.m.adapter.decisionText.set("a", idFormat("uuid"));
  await gone.m.settle();
  gone.live.splice(0, 1);
  const after = await setup(spec(), [gone.source("all")]);
  await after.settle();
  assert.deepEqual(handedTo(after.adapter, "c"), []);
});

test("staging: a node waits until the earlier work it rests on is finished, and with `wait: ruled` until it is ruled on", async () => {
  const { m, source } = await earlier();
  m.adapter.decisionText.set("a", idFormat("uuid"));
  const t = await setup(spec(), [source("same-node", "ruled")]);
  await t.settle(4);
  assert.equal(t.adapter.requests.length, 0, "nothing in m has run");

  await m.settle();
  await t.settle(4);
  assert.deepEqual(t.adapter.requests.map((r) => r.context.key), ["c"], "c rests on no decision; a waits for a ruling, and b and d wait for a");

  await m.controller.rule(MID, { outcome: "confirm" });
  const summary = await t.settle();
  assert.deepEqual(summary.done.sort(), ["a", "b", "c", "d"]);
});

test("staging: a decision overruled in the earlier engagement sends back the work that was handed it, once, after the earlier work is redone", async () => {
  const { m, source } = await earlier();
  m.adapter.decisionText.set("a", idFormat("uuid"));
  await m.settle();
  const t = await setup(spec(), [source()]);
  await t.settle();
  const ranOnce = t.adapter.requests.length;

  await m.controller.rule(MID, { outcome: "overrule", replacementChoice: "slug", reason: "ids appear in emails" });
  await t.controller.tick();
  for (const key of ["a", "b", "d"]) {
    const s = t.ledger.nodes.get(key)!;
    assert.deepEqual([s.terminal, s.stepId, s.generation], [undefined, null, 1], key);
  }
  assert.equal(t.ledger.nodes.get("c")?.terminal, "done", "c was never handed it");
  assert.deepEqual(t.ledger.of("inputs-changed").map((e) => [e.nodeKey, e.decisions]), [["a", [{ kind: "decision", id: MID, version: "2" }]]]);
  assert.match(t.ledger.nodes.get("a")!.refs["lastCheckFailure"]!, /m\/a\/id-format .* now says "Readable slugs"\. A person ruled so\. Reason: ids appear in emails/);

  // m's node a was reopened by the ruling and has not rerun: t waits for it.
  await t.settle(4);
  assert.equal(t.adapter.requests.length, ranOnce, "nothing is redone on a moving base");
  assert.equal(t.ledger.of("reopened").length, 3, "and the same change does not reopen anything twice");

  // The earlier work moved its branch when it was redone: the rerun here is told to build on it.
  t.adapter.exec = async (_ws: WorkspaceRef, command: string[]) => ({
    exitCode: 0,
    stdout: command[1] === "merge-base" ? "1111111111111111\n" : command[1] === "rev-parse" ? "2222222222222222\n" : "",
    stderr: "",
    durationMs: 0,
  });
  await m.settle();
  const summary = await t.settle();
  assert.deepEqual(summary.done.sort(), ["a", "b", "c", "d"]);
  assert.match(t.adapter.for("a").at(-1)!.context.facts["lastValidateFailure"]!, /The base branch main has moved since this work started \(from 111111111111 to 222222222222\)\. Merge main into your branch first/);
  assert.deepEqual(t.adapter.for("a").at(-1)!.inputs?.decisions, [{ kind: "decision", id: MID, version: "2" }]);
  assert.equal(t.adapter.for("c").length, 1);
  assert.equal(t.ledger.of("reopened").length, 3);
});

test("staging: precedent crosses with the decisions, and a ruling on an earlier decision is refused here with the place to make it", async () => {
  const { m, source } = await earlier();
  m.adapter.decisionText.set("a", idFormat("uuid"));
  await m.controller.addStandingRule({ class: "naming", statement: "Names follow the glossary." });
  await m.settle();
  await m.controller.rule(MID, { outcome: "confirm", effect: "class-in-scope" });

  const t = await setup(spec(), [source()]);
  await t.controller.addStandingRule({ class: "naming", statement: "Events are named in the past tense." });
  await t.settle();
  const handed = JSON.parse(t.adapter.for("c")[0]!.context.facts["precedentsInForce"]!) as Array<{ id: string; authority: string }>;
  assert.deepEqual(handed.map((p) => [p.id, p.authority]), [["t/naming/1", "standing"], ["m/naming/1", "standing"], [`${MID}#case`, "case"]]);

  await assert.rejects(t.controller.rule(MID, { outcome: "confirm" }), /belongs to the earlier engagement m; rule on it there/);
});

// ----- two controllers on one engagement -----

/** A ledger that refuses a conditional write when the node has been written about since, as a DCB store does. */
class SharedLedger extends MemLedger {
  private n = 0;
  private readonly lastFor = new Map<string, number>();
  override async load() {
    return { nodes: [...this.nodes.values()].map((x) => structuredClone(x)), events: [...this.events], position: String(this.n) };
  }
  private guard(nodeKey: string | undefined, condition?: { nodeKey: string; after: string }) {
    if (condition && (this.lastFor.get(condition.nodeKey) ?? 0) > Number(condition.after)) return { ok: false as const, conflict: true as const, position: String(this.n) };
    this.n += 1;
    if (nodeKey) this.lastFor.set(nodeKey, this.n);
    return null;
  }
  override async setNodeState(state: NodePipelineState, condition?: { nodeKey: string; after: string }) {
    const refused = this.guard(state.nodeKey, condition);
    if (refused) return refused as never;
    this.nodes.set(state.nodeKey, structuredClone(state));
    return { ok: true as const, position: String(this.n) };
  }
  override async append(event: LedgerEvent, condition?: { nodeKey: string; after: string }) {
    const refused = this.guard("nodeKey" in event ? event.nodeKey : undefined, condition);
    if (refused) return refused as never;
    this.events.push({ at: new Date().toISOString(), event });
    return { ok: true as const, position: String(this.n) };
  }
}

test("claims: two controllers share an engagement and every node is worked exactly once", async () => {
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-claims-")));
  const ledger = new SharedLedger();
  const make = (id: string) => new Controller(spec(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {}, claims: { id, ttlMs: 60_000 } });
  const one = make("one");
  const two = make("two");
  await one.plan();
  await two.plan();
  // Interleaved, and within a round both go for the same nodes at the same moment.
  for (let i = 0; i < 14; i++) await Promise.all([one.tick(), two.tick()]);
  assert.deepEqual((await one.summary()).done.sort(), ["a", "b", "c", "d"]);
  for (const key of ["a", "b", "c", "d"]) {
    assert.equal(ledger.of("dispatched").filter((e) => e.nodeKey === key).length, 1, `${key} dispatched once`);
    assert.equal(adapter.for(key).length, 1, `${key} ran once`);
    const holders = new Set(ledger.of("claimed").filter((e) => e.nodeKey === key).map((e) => e.by));
    assert.equal(holders.size, 1, `${key} was held by one controller throughout`);
  }
  assert.ok(new Set(ledger.of("claimed").map((e) => e.by)).size >= 1);
});

test("claims: a claim that lapses is taken over, and the newcomer starts from the ledger's state", async () => {
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-claims-")));
  const ledger = new SharedLedger();
  const make = (id: string, ttlMs: number) => new Controller(spec(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {}, claims: { id, ttlMs } });
  const first = make("first", 30);
  await first.plan();
  await first.tick(); // claims a and c, enters their first step, then "dies"
  assert.deepEqual([...new Set(ledger.of("claimed").map((e) => e.by))], ["first"]);
  const second = make("second", 60_000);
  await second.plan();
  await second.tick();
  assert.equal(ledger.of("claimed").filter((e) => e.by === "second").length, 0, "the first controller's claims are still live");
  await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 14; i++) await second.tick();
  assert.deepEqual((await second.summary()).done.sort(), ["a", "b", "c", "d"]);
  assert.equal(adapter.for("a").length, 1, "the work the first controller started was continued, not started again");
});

test("claims: a controller that stops on purpose gives its nodes back at once", async () => {
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-claims-")));
  const ledger = new SharedLedger();
  const make = (id: string) => new Controller(spec(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {}, claims: { id, ttlMs: 60_000 } });
  const first = make("first");
  await first.plan();
  await first.tick(); // claims a and c for a minute
  await first.shutdown();
  const second = make("second");
  await second.plan();
  for (let i = 0; i < 14; i++) await second.tick();
  assert.deepEqual((await second.summary()).done.sort(), ["a", "b", "c", "d"], "no waiting out a minute-long claim");
  assert.equal(adapter.for("a").length, 1, "the work the first controller started was continued, not started again");
});

test("claims: a controller that stops gives back only what is still its own, and never writes over another's claim", async () => {
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-claims-")));
  const ledger = new SharedLedger();
  const first = new Controller(spec(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {}, claims: { id: "first", ttlMs: 60_000 } });
  await first.plan();
  await first.tick(); // claims a and c
  // As if first had stalled past its claim on a, and second had taken the node: first still believes it holds it.
  const until = new Date(Date.now() + 60_000).toISOString();
  await ledger.append({ kind: "claimed", nodeKey: "a", by: "second", until });
  await first.shutdown();
  const lastClaim = (node: string) => ledger.of("claimed").filter((e) => e.nodeKey === node).at(-1)!;
  assert.deepEqual([lastClaim("a").by, lastClaim("a").until], ["second", until], "a release over second's claim would have let a third controller take a node that is held");
  assert.equal(lastClaim("c").by, "first");
  assert.ok(Date.parse(lastClaim("c").until) <= Date.now(), "the node that was still first's is given back");
});

/** a settles; its rerun (after an overrule) is held running; a second overrule reopens a again while that task is live. */
async function reopenWhileRunning(guarantees?: Partial<AdapterGuarantees>) {
  const logs: string[] = [];
  const adapter = new DecidingAdapter(await mkdtemp(join(tmpdir(), "percheron-decisions-")));
  if (guarantees) adapter.guarantees = { ...HARNESS, ...guarantees };
  const ledger = new MemLedger();
  const controller = new Controller(spec(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: (l) => logs.push(l) });
  await controller.plan();
  const settle = async (ticks = 12) => { for (let i = 0; i < ticks; i++) await controller.tick(); };
  adapter.decisionText.set("a", idFormat("uuid"));
  await settle();
  await controller.rule(ID, { outcome: "overrule", replacementChoice: "slug", reason: "emails" });
  adapter.hold = true;
  await settle(3);
  const live = ledger.nodes.get("a")!.activeTask!;
  assert.ok(live && adapter.held.has(live.id), "a's rerun is running");
  await controller.rule(ID, { outcome: "overrule", replacementChoice: "uuid", reason: "back again" });
  return { adapter, ledger, controller, logs, live, settle };
}

test("cancel: a node sent back while its task runs has that task cancelled", async () => {
  const { adapter, ledger, live } = await reopenWhileRunning();
  assert.deepEqual(adapter.cancelled, [live.id]);
  assert.equal(ledger.nodes.get("a")!.abandoned, undefined);
  assert.equal(ledger.of("abandoned").length, 0);
});

test("cancel false: the controller does not pretend; the task is marked abandoned and its later result is ignored", async () => {
  const { adapter, ledger, logs, live, settle } = await reopenWhileRunning({ cancel: false });
  assert.deepEqual(adapter.cancelled, [], "cancel() is not called on an adapter that cannot cancel");
  assert.ok(logs.some((l) => l.includes(`a: could not stop task ${live.id} (implement): fake cannot stop a task`)), logs.join("\n"));
  assert.deepEqual(ledger.of("abandoned").map((e) => [e.task.id, e.reason, e.stepId]), [[live.id, "not-cancellable", "implement"]]);
  assert.deepEqual(ledger.nodes.get("a")!.abandoned?.map((a) => a.ref.id), [live.id]);

  // The abandoned task finishes `done` with the old choice. Collected, recorded, not routed, not harvested.
  adapter.hold = false;
  adapter.held.delete(live.id);
  const decidedBefore = ledger.of("decided").length;
  await settle(1);
  assert.deepEqual(ledger.of("abandoned-exited").map((e) => [e.task.id, e.exit]), [[live.id, "done"]]);
  assert.equal(ledger.nodes.get("a")!.abandoned, undefined);
  assert.equal(ledger.of("exited").filter((e) => e.nodeKey === "a").length, 1, "only the first run: the abandoned rerun's exit was never routed");
  assert.equal(ledger.of("decided").length, decidedBefore, "its decisions were not harvested");
  await settle();
  assert.equal(ledger.nodes.get("a")!.terminal, "done");
  assert.equal(ledger.of("exited").filter((e) => e.nodeKey === "a").length, 2, "then the new generation's run");
});

test("abandoned: a task the adapter no longer knows is dropped and recorded, not polled forever", async () => {
  const { adapter, ledger, logs, live, settle } = await reopenWhileRunning({ cancel: false });
  // The task's record is gone (a deleted state directory): status() can only throw.
  const status = adapter.status.bind(adapter);
  let polls = 0;
  adapter.status = async (ref) => {
    if (ref.id !== live.id) return status(ref);
    polls++;
    throw new Error(`fake: unknown task ${ref.id}`);
  };
  await settle(1);
  assert.equal(polls, 1);
  assert.equal(ledger.nodes.get("a")!.abandoned, undefined, "the entry is gone");
  const lost = ledger.of("abandoned-exited");
  assert.deepEqual(lost.map((e) => [e.task.id, e.exit, e.artifacts.length]), [[live.id, "failed", 0]]);
  assert.match(lost[0]!.violations?.[0] ?? "", /^abandoned-lost: the adapter no longer knows task /);
  assert.ok(logs.some((l) => l.includes(`a: abandoned task ${live.id} (implement) dropped: abandoned-lost`)), logs.join("\n"));
  adapter.hold = false;
  await settle();
  assert.equal(polls, 1, "never asked again");
  assert.equal(ledger.nodes.get("a")!.terminal, "done", "the node went on regardless");
});

test("abandoned: a status that keeps failing is retried, then given up on after a day", async () => {
  const { adapter, ledger, live, settle } = await reopenWhileRunning({ cancel: false });
  const status = adapter.status.bind(adapter);
  let polls = 0;
  let failing = true;
  adapter.status = async (ref) => {
    if (ref.id !== live.id || !failing) return status(ref);
    polls++;
    throw new Error("fake: the server did not answer");
  };
  await settle(2);
  assert.ok(polls >= 2, "an error that may pass is asked again");
  assert.deepEqual(ledger.nodes.get("a")!.abandoned?.map((a) => a.ref.id), [live.id]);
  assert.equal(ledger.of("abandoned-exited").length, 0);

  const backdate = async (field: "since" | "failingSince") => {
    const state = structuredClone(ledger.nodes.get("a")!);
    state.abandoned![0]![field] = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await ledger.setNodeState(state);
  };
  const firstFailure = ledger.nodes.get("a")!.abandoned![0]!.failingSince;
  assert.ok(firstFailure, "the run of failures is timed from its first");

  // Abandoned long ago is not failing for long: the limit counts from the first failure, not from abandonment.
  await backdate("since");
  await settle(1);
  assert.equal(ledger.nodes.get("a")!.abandoned?.[0]?.failingSince, firstFailure);
  assert.equal(ledger.of("abandoned-exited").length, 0);

  // One poll that answers ends the run of failures; the next failure starts a new one.
  await backdate("failingSince");
  failing = false;
  await settle(1);
  assert.deepEqual(ledger.nodes.get("a")!.abandoned?.map((a) => [a.ref.id, a.failingSince]), [[live.id, undefined]], "it answered (still running): kept, and the clock cleared");
  failing = true;
  await settle(1);
  assert.equal(ledger.of("abandoned-exited").length, 0, "a day-old failure before the answer does not count");

  // A day of nothing but failures.
  await backdate("failingSince");
  const before = polls;
  await settle(1);
  assert.equal(polls, before + 1);
  assert.equal(ledger.nodes.get("a")!.abandoned, undefined);
  assert.match(ledger.of("abandoned-exited")[0]!.violations?.[0] ?? "", /^abandoned-lost: the status of task .* could not be read for 25h \(fake: the server did not answer\)/);
});

test("abandoned: a status() that rejects with a bare string is read like any other failure", async () => {
  const { adapter, ledger, live, settle } = await reopenWhileRunning({ cancel: false });
  const status = adapter.status.bind(adapter);
  let thrown: unknown = "the server did not answer";
  adapter.status = async (ref) => {
    if (ref.id !== live.id) return status(ref);
    throw thrown; // not an Error: `.message` on it is undefined
  };
  await settle(1);
  assert.deepEqual(ledger.nodes.get("a")!.abandoned?.map((a) => a.ref.id), [live.id], "kept and asked again; the tick did not throw");
  assert.ok(ledger.nodes.get("a")!.abandoned![0]!.failingSince);
  thrown = `fake: unknown task ${live.id}`;
  await settle(1);
  assert.equal(ledger.nodes.get("a")!.abandoned, undefined);
  assert.match(ledger.of("abandoned-exited")[0]!.violations?.[0] ?? "", /^abandoned-lost: the adapter no longer knows task .* \(fake: unknown task /);
});

test("a standing rule written for every class takes a decision of another class; one that is not stays within its own (#55)", async () => {
  const { adapter, ledger, controller, settle } = await setup(spec(["naming", "field-shape"]));
  const wide = await controller.addStandingRule({ class: "naming", statement: "The request id is `requestId` wherever it appears.", everyClass: true });
  const narrow = await controller.addStandingRule({ class: "naming", statement: "Screens are named for what the user does." });
  const d = (key: string, cls: string, applies: string) => ({ key, class: cls, question: `${key}?`, options: [{ id: "x", text: "X" }, { id: "y", text: "Y" }], choice: "x", basis: ["a.md:1"], confidence: "high", reversibility: "cheap", applies });
  adapter.decisionText.set("a", JSON.stringify([d("id-field", "field-shape", wide.ref.id), d("screen-field", "field-shape", narrow.ref.id)]));
  await settle();
  const queue = await controller.decisions();
  assert.deepEqual(queue.filter((q) => q.status === "in-force").map((q) => q.record.ref.id), ["t/a/screen-field"], "only the decision the narrow rule cannot take is left for a person");
  assert.equal(queue.find((q) => q.record.ref.id === "t/a/id-field")!.rulings[0]!.ruledBy.id, `rule/${wide.ref.id}`);
  assert.equal(ledger.of("decided").find((e) => e.nodeKey === "a")!.dropped!.length, 1);
  const handed = (await controller.precedents()).precedents.find((p) => p.ref.id === wide.ref.id)!;
  assert.equal(handed.everyClass, true);
});

test("a decision's cited lines are pinned as the step left them, what would prove it wrong is kept, and a later agent is handed that", async () => {
  const { adapter, ledger, settle } = await setup();
  adapter.files.set("docs/model.md", ["# Model", ...Array.from({ length: 10 }, () => ""), "  Loan ids appear in emails to members.  "].join("\n"));
  const decision = JSON.parse(idFormat("uuid"))[0];
  adapter.decisionText.set("a", JSON.stringify([{ ...decision, basis: ["docs/model.md:12", "docs/model.md:99", "docs/gone.md:3", "constitution §4"], wrongIf: "  Staff have to read loan ids aloud.  " }]));
  await settle();

  const [decided] = ledger.of("decided").filter((e) => e.nodeKey === "a");
  const record = decided!.decisions[0]!;
  assert.equal(record.wrongIf, "Staff have to read loan ids aloud.");
  assert.deepEqual(record.basis.map((b) => [b.cite, b.pin?.line]), [["docs/model.md:12", 12], ["docs/model.md:99", undefined], ["docs/gone.md:3", undefined], ["constitution §4", undefined]]);
  assert.match(record.basis[0]!.pin!.sha256, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(decided).includes("appear in emails"), "the cited line's text is not on the ledger");
  assert.deepEqual(decided!.unpinned, [
    "id-format: basis cites docs/model.md:99, and the file has no text on that line",
    "id-format: basis cites docs/gone.md:3, and there is no such file",
  ]);
  assert.equal(decided!.dropped, undefined, "a citation that could not be pinned refuses nothing");

  const handed = adapter.for("b")[0]!.context.facts["decisionsInForce"] ?? "";
  assert.match(handed, /"wrongIf":\s*"Staff have to read loan ids aloud\."/);
});
