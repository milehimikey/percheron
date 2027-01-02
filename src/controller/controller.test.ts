/**
 * Controller: dispatch-time budget guard + limit propagation + violation
 * feedback. In-memory doubles for provider, adapter, ledger — no model calls.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { Adapter, AdapterGuarantees, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import type { Provider } from "../contracts/provider.js";
import { Controller } from "./controller.js";
import type { EngagementSpec } from "./spec.js";

import type { Precedent } from "../contracts/decision.js";
import { flakyTests } from "./flakes.js";
import { PrMergedObserver, checkId, statusId } from "../observers/pr-merged.js";
import { scorecard } from "./scorecard.js";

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
  kinds() {
    return this.events.map((e) => e.event.kind);
  }
}

const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };

/**
 * Scripted adapter: each createTask pops the next result off the queue. It
 * stands in for a harness whose stops are scripted (a violation in the
 * result), so it declares every guarantee unless a test says otherwise.
 */
class ScriptedAdapter implements Adapter {
  requests: TaskRequest[] = [];
  results: TaskResult[] = [];
  guarantees: AdapterGuarantees = HARNESS;
  constructor(private readonly script: TaskResult[]) {
    this.results = [...script];
  }
  info() {
    return { id: "fake", version: "0", observation: ["poll" as const], workspaceKinds: ["worktree" as const], guarantees: this.guarantees };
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
    const result = this.results[Number(ref.id) - 1];
    if (!result) throw new Error("unscripted task");
    return { state: "exited", result };
  }
  async cancel(_ref?: TaskRef) {}
  async exec(_ws: WorkspaceRef, _command: string[]) {
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  }
}

const provider: Provider<unknown> = {
  info: () => ({ id: "fake", version: "0", requires: [] }),
  parseConfig: (raw) => raw,
  preflight: async () => [],
  deriveGraph: async () => ({
    nodes: [{ key: "n1", dependsOn: [], meta: {} }],
    derivedFrom: { id: "fake", version: "0" },
  }),
  readiness: async () => ({ ready: true, blockedBy: [] }),
  nodeContext: async (_c, node) => ({ key: node.key, briefRefs: [], facts: {} }),
  onTransition: async () => {},
};

function spec(budgets: EngagementSpec["budgets"]): EngagementSpec {
  return {
    name: "t",
    work: { provider: "fake", config: {} },
    roles: { implementer: { adapter: "fake" } },
    pipeline: {
      entry: "implement",
      guards: { maxRounds: 5, maxHops: 20 },
      steps: [
        {
          id: "implement",
          kind: "agent",
          role: "implementer",
          contractRef: "roles/implementer.md",
          produces: ["report"],
          on: { done: "node-done", failed: "implement", blocked: "escalate" },
        },
      ],
    },
    ...(budgets ? { budgets } : {}),
  };
}

const done = (usd: number): TaskResult => ({
  exit: "done",
  artifacts: [{ kind: "report", ref: "/dev/null" }],
  spend: { usd },
});
const failed = (usd: number, violations?: string[]): TaskResult => ({
  exit: "failed",
  artifacts: [],
  spend: { usd },
  ...(violations ? { violations } : {}),
});

async function run(s: EngagementSpec, adapter: ScriptedAdapter, ticks = 6) {
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < ticks; i++) await c.tick();
  return { ledger, summary: await c.summary() };
}

test("limits ride into the dispatch: remaining node budget + per-task caps", async () => {
  const adapter = new ScriptedAdapter([done(0.5)]);
  await run(spec({ perNodeUsd: 2, perTask: { usd: 5, maxTurns: 30, timeoutMs: 60_000 } }), adapter);
  assert.equal(adapter.requests.length, 1);
  assert.deepEqual(adapter.requests[0]?.limits, { usd: 2, maxTurns: 30, timeoutMs: 60_000 });
});

test("per-task usd is capped by the spec's per-task ceiling when smaller than headroom", async () => {
  const adapter = new ScriptedAdapter([done(0.5)]);
  await run(spec({ perNodeUsd: 10, perTask: { usd: 3 } }), adapter);
  assert.equal(adapter.requests[0]?.limits?.usd, 3);
});

test("no budgets → no limits field at all", async () => {
  const adapter = new ScriptedAdapter([done(0.5)]);
  await run(spec(undefined), adapter);
  assert.equal("limits" in (adapter.requests[0] ?? {}), false);
});

test("a successful exit that overshoots the cap is NOT killed after the fact", async () => {
  // Benchmark finding: the post-exit guard escalated a run that had already
  // produced its artifacts. Now: done routes as done; spend is recorded.
  const adapter = new ScriptedAdapter([done(14.3)]);
  const { ledger, summary } = await run(spec({ perNodeUsd: 12 }), adapter);
  assert.deepEqual(summary.done, ["n1"]);
  assert.ok(!ledger.kinds().includes("guard-exceeded"));
  assert.equal(ledger.nodes.get("n1")?.spend.usd, 14.3);
});

test("the budget guard bites at the NEXT dispatch, before any spend", async () => {
  // Round 0 fails having spent 1.2 of a 1.0 cap; the retry must not launch.
  const adapter = new ScriptedAdapter([failed(1.2), done(0.1)]);
  const { ledger, summary } = await run(spec({ perNodeUsd: 1 }), adapter);
  assert.equal(adapter.requests.length, 1, "retry was dispatched despite exhausted budget");
  assert.deepEqual(summary.escalated, ["n1"]);
  const guard = ledger.events.find((e) => e.event.kind === "guard-exceeded")?.event;
  assert.ok(guard && guard.kind === "guard-exceeded");
  assert.equal(guard.exceeded.guard, "budget");
  assert.equal(guard.exceeded.limit, 1);
  assert.equal(guard.exceeded.actual, 1.2);
});

test("dispatchFloorUsd treats thin headroom as exhausted", async () => {
  const adapter = new ScriptedAdapter([failed(0.9), done(0.1)]);
  const { summary } = await run(spec({ perNodeUsd: 1, dispatchFloorUsd: 0.25 }), adapter);
  assert.equal(adapter.requests.length, 1);
  assert.deepEqual(summary.escalated, ["n1"]);
});

test("the retry carries the remaining headroom, not the full cap", async () => {
  const adapter = new ScriptedAdapter([failed(0.4), done(0.1)]);
  await run(spec({ perNodeUsd: 1 }), adapter);
  assert.equal(adapter.requests.length, 2);
  assert.equal(adapter.requests[0]?.limits?.usd, 1);
  assert.ok(Math.abs((adapter.requests[1]?.limits?.usd ?? 0) - 0.6) < 1e-9);
});

test("engagement goalSpec and briefing lead every agent's briefRefs", async () => {
  const adapter = new ScriptedAdapter([done(0.1)]);
  const s = spec(undefined);
  s.engagement = { goalSpec: "/abs/goal-spec.md", briefing: "/abs/briefing.md" };
  await run(s, adapter);
  assert.deepEqual(adapter.requests[0]?.context.briefRefs, ["/abs/goal-spec.md", "/abs/briefing.md"]);
});

test("adapter violations demote the exit and ride into the retry as named feedback", async () => {
  const adapter = new ScriptedAdapter([
    { ...done(0.1), violations: ["workspace-escape: 1 path(s) written to the main checkout"] },
    done(0.1),
  ]);
  const { ledger, summary } = await run(spec({ perNodeUsd: 5 }), adapter);
  assert.deepEqual(summary.done, ["n1"]);
  assert.equal(adapter.requests.length, 2, "violating task must be retried, not accepted");
  const exited = ledger.events.filter((e) => e.event.kind === "exited" && e.event.stepId === "implement");
  assert.equal(exited[0]?.event.kind === "exited" && exited[0].event.exit, "failed");
  const feedback = adapter.requests[1]?.context.facts["lastValidateFailure"] ?? "";
  assert.match(feedback, /workspace-escape/);
  assert.match(feedback, /violated harness guarantees/);
});

test("check steps run asynchronously: a slow check never blocks the tick loop", async () => {
  // Two nodes; node A's check takes 300ms. While it runs, node B must still
  // be collected on the next tick.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const adapter = new ScriptedAdapter([done(0.1), done(0.1)]);
  adapter.exec = async () => { await gate; return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 }; };
  const twoNodes: Provider<unknown> = {
    ...provider,
    deriveGraph: async () => ({
      nodes: [{ key: "n1", dependsOn: [], meta: {} }, { key: "n2", dependsOn: [], meta: {} }],
      derivedFrom: { id: "fake", version: "0" },
    }),
  };
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "validate", failed: "escalate" } },
    { id: "validate", kind: "check", run: [["true"]], on: { done: "node-done", failed: "escalate" } },
  ];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: twoNodes, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  await c.tick(); // dispatch both
  await c.tick(); // collect both exits → both enter validate
  const t0 = Date.now();
  await c.tick(); // checks START; the tick must return without waiting on exec
  assert.ok(Date.now() - t0 < 200, "tick blocked on the check");
  let sum = await c.summary();
  assert.equal(sum.pending.length, 2);
  await c.tick(); // still running: nothing collected, nothing blocked
  assert.equal((await c.summary()).done.length, 0);
  release();
  await new Promise((r) => setTimeout(r, 20));
  await c.tick(); // both checks collected
  sum = await c.summary();
  assert.deepEqual(sum.done.sort(), ["n1", "n2"]);
  assert.equal(ledger.kinds().filter((k) => k === "check").length, 2);
});

test("failureExcerpt keeps the failing test names and assertion text, drops INFO noise", async () => {
  const { failureExcerpt } = await import("./controller.js");
  const gradle = [
    "> Task :compileKotlin",
    "FulfillHoldTest > fulfils the oldest hold() FAILED",
    "    org.opentest4j.AssertionFailedError: expected: <h1> but was: <h2>",
    "        at FulfillHoldTest.kt:42",
    ...Array.from({ length: 40 }, (_, i) => `2026-10-31T00:42:08.556-06:00  INFO 36550 --- [ionShutdownHook] PooledStreamingEventProcessor : Stopping processor ${i}`),
    "731 tests completed, 6 failed",
    "FAILURE: Build failed with an exception.",
    "> There were failing tests. See the report at: file:///x/index.html",
  ].join("\n");
  const ex = failureExcerpt(gradle);
  assert.match(ex, /fulfils the oldest hold\(\) FAILED/);
  assert.match(ex, /expected: <h1> but was: <h2>/);
  assert.match(ex, /731 tests completed, 6 failed/);
  assert.ok(!/INFO 36550/.test(ex), "INFO noise must be dropped");
  assert.ok(ex.split("\n").length < 20);
});

test("reopen: a human un-escalates a node; it re-enters at round 0 with its failure as feedback", async () => {
  // maxRounds=1: one retry on the implement->implement edge; the second
  // failure exhausts it → escalated. Reopen → dispatch again.
  const adapter = new ScriptedAdapter([failed(0.1), failed(0.1), done(0.1)]);
  const s = spec({ perNodeUsd: 5 });
  s.pipeline.guards.maxRounds = 1;
  // Tight enough that the hops of the two failed rounds would exceed it if
  // they carried over (benchmark: a reopened node died at 17/16 on step one).
  s.pipeline.guards.maxHops = 3;
  s.work.transitions = { onEscalate: "held", onReopen: "planned" };
  const transitions: string[] = [];
  const p: Provider<unknown> = { ...provider, onTransition: async (_c, _k, t) => { transitions.push(t.to); } };
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: p, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  assert.equal(adapter.requests.length, 2);
  await assert.rejects(c.reopen("ghost", "x"), /not a node/);
  const hopsBefore = ledger.nodes.get("n1")!.hops;
  assert.ok(hopsBefore >= 2, `two failed rounds consumed hops (${hopsBefore})`);
  await c.reopen("n1", "lint slip after a real fix; one more round");
  assert.deepEqual(transitions.slice(-1), ["planned"]);
  assert.equal(ledger.nodes.get("n1")!.hops, 0, "hops restart per reopen generation");
  assert.equal(ledger.nodes.get("n1")!.lifetimeHops, hopsBefore, "lifetime hops are kept for reporting");
  assert.ok(ledger.kinds().includes("reopened"));
  for (let i = 0; i < 4; i++) await c.tick();
  assert.equal(adapter.requests.length, 3, "reopened node must dispatch again");
  assert.equal(adapter.requests[0]?.idempotencyKey, "t/n1/implement/r0");
  assert.equal(adapter.requests[2]?.idempotencyKey, "t/n1/implement/g1r0", "a reopened round 0 must be a NEW idempotency key");
  assert.equal(adapter.requests[2]?.context.facts["lastValidateFailure"], undefined, "scripted failures carry no check feedback");
  assert.deepEqual((await c.summary()).done, ["n1"]);
  await assert.rejects(c.reopen("n1", "again"), /is done; there is nothing to reopen/);
});

test("failureExcerpt: a WARN storm does not bury the one real assertion", async () => {
  const { failureExcerpt } = await import("./controller.js");
  const out = [
    ...Array.from({ length: 80 }, (_, i) => `2026-10-31T01:13:31.180-06:00  WARN 13276 --- [n.tokenprobe]-0] o.a.m.e.p.streaming.pooled.Coordinator   : Processor [x${i}] Exception occurred while starting work packages`),
    "io.grpc.StatusRuntimeException: UNAVAILABLE",
    "\tat io.grpc.Status.asRuntimeException(Status.java:532) ~[grpc-api-1.79.0.jar:1.79.0]",
    "MyHoldsEndpointTest > lists holds() FAILED",
    "    java.lang.AssertionError: JSON path \"$[0].status\" expected:<waiting> but was:<ready-for-pickup>",
    "732 tests completed, 1 failed",
  ].join("\n");
  const ex = failureExcerpt(out);
  assert.match(ex, /MyHoldsEndpointTest > lists holds\(\) FAILED/);
  assert.match(ex, /expected:<waiting> but was:<ready-for-pickup>/);
  assert.ok(!/WARN 13276/.test(ex));
  assert.ok(ex.split("\n").length <= 6, ex);
});

test("reject: the human at a parked gate says no → the gate's failed route (escalate) → reopen carries the note", async () => {
  const adapter = new ScriptedAdapter([done(0.1), done(0.1)]);
  const s = spec({ perNodeUsd: 5 });
  s.pipeline.steps[0]!.on = { done: "merge-gate", failed: "implement", blocked: "escalate" };
  s.pipeline.steps.push({
    id: "merge-gate",
    kind: "human",
    gate: { summary: "merge it" },
    acceptance: { observer: "never", candidateRef: "branch", verdicts: ["merged"] },
    on: { done: "node-done", failed: "escalate" },
  });
  s.work.transitions = { onEscalate: "held", onReopen: "planned" };
  const transitions: string[] = [];
  const p: Provider<unknown> = { ...provider, onTransition: async (_c, _k, t) => { transitions.push(t.to); } };
  const ledger = new MemLedger();
  const never = { id: "never", check: async () => ({ satisfied: false, evidence: [] }) };
  const c = new Controller(s, { provider: p, adapters: { fake: adapter }, observers: { never }, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 4; i++) await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"], "node parks at the gate");
  await assert.rejects(c.rejectGate("ghost", "x"), /not a node/);
  await c.rejectGate("n1", "critic's major stands: ordering is not guaranteed in the app", { feedback: "use the hook shape" });
  assert.deepEqual((await c.summary()).escalated, ["n1"], "the gate's failed route escalates");
  assert.ok(ledger.kinds().includes("gate-rejected"));
  assert.deepEqual(transitions.slice(-1), ["held"]);
  await assert.rejects(c.rejectGate("n1", "again"), /not parked/);
  await c.reopen("n1", "rework under the clarified ruling");
  for (let i = 0; i < 3; i++) await c.tick();
  assert.equal(adapter.requests.length, 2, "reopened node dispatches again");
  assert.equal(adapter.requests[1]?.context.facts["lastValidateFailure"], "human note: use the hook shape");
});

/** ScriptedAdapter whose exec answers from a script keyed by the command's binary. */
class ExecAdapter extends ScriptedAdapter {
  evidence: Array<{ nodeKey: string; name: string; content: string }> = [];
  constructor(script: TaskResult[], private readonly execs: Record<string, Array<{ exitCode: number; stdout?: string }>>) {
    super(script);
  }
  /** Bases git does not know by their bare name in this workspace, as in a sandbox's clone. */
  remoteOnly: string[] = [];
  override async exec(_ws: WorkspaceRef, command: string[]) {
    // Asking whether a ref exists is answered from `remoteOnly`, not from the script.
    if (command.slice(0, 4).join(" ") === "git rev-parse --quiet --verify") {
      return { exitCode: this.remoteOnly.includes((command[4] ?? "").replace("^{commit}", "")) ? 1 : 0, stdout: "", stderr: "", durationMs: 0 };
    }
    const next = this.execs[command[0] ?? ""]?.shift();
    if (!next) return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
    return { exitCode: next.exitCode, stdout: next.stdout ?? "", stderr: "", durationMs: 0 };
  }
  async recordEvidence(nodeKey: string, name: string, content: string) {
    this.evidence.push({ nodeKey, name, content });
    return `/ev/${nodeKey}/${name}`;
  }
}

function pipelineWithCheck(): EngagementSpec {
  const s = spec({ perNodeUsd: 50 });
  s.roles["critic"] = { adapter: "fake" };
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "roles/implementer.md", produces: ["report"], on: { done: "validate", failed: "implement", blocked: "escalate" } },
    { id: "validate", kind: "check", run: [["./gradlew", "test", "--quiet"]], on: { done: "critique", failed: "implement" } },
    { id: "critique", kind: "agent", role: "critic", contractRef: "roles/critic.md", produces: ["report"], on: { done: "node-done", failed: "implement", blocked: "escalate" } },
  ];
  return s;
}

test("rounds are counted per loop-back edge: a validate slip does not spend a findings round", async () => {
  // implement → validate FAIL → implement → validate ok → critique failed → implement
  //           → validate ok → critique failed → escalate (critique->implement taken twice, max 1).
  // Under one shared counter the FIRST critique failure would already have escalated.
  // Agent results in dispatch order: implement, implement (after the slip), critique, implement, critique.
  const adapter = new ExecAdapter(
    [done(0.1), done(0.1), failed(0.1), done(0.1), failed(0.1)],
    { "./gradlew": [{ exitCode: 1, stdout: "e: Foo.kt:3:1 Unresolved reference\nBUILD FAILED" }] },
  );
  const s = pipelineWithCheck();
  s.pipeline.guards.maxRounds = 1;
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 30; i++) await c.tick();
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  assert.equal(adapter.requests.length, 5, "three implement dispatches and two critiques");
  const state = ledger.nodes.get("n1")!;
  assert.deepEqual(state.rounds, { "validate->implement": 1, "critique->implement": 2 });
  assert.equal(state.round, 3, "the monotonic round still counts every loop-back");
  const guard = ledger.events.map((e) => e.event).find((e) => e.kind === "guard-exceeded");
  assert.ok(guard && guard.kind === "guard-exceeded");
  assert.deepEqual(guard.exceeded, { guard: "maxRounds", limit: 1, actual: 2, nodeKey: "n1", detail: "critique->implement" });
  assert.match(adapter.requests[1]?.context.facts["lastValidateFailure"] ?? "", /Unresolved reference/);
});

test("check failure under gradle --quiet: the JUnit XML names the test, the full output is filed as evidence", async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.toolshed.HoldsToFulfillProjectionTest" tests="2" failures="1">
  <testcase name="fulfilled hold leaves the list()" classname="com.toolshed.HoldsToFulfillProjectionTest" time="0.1">
    <failure message="expected:&lt;0&gt; but was:&lt;1&gt;&#10;second line" type="AssertionError">stack</failure>
  </testcase>
  <testcase name="placed hold appears()" classname="com.toolshed.HoldsToFulfillProjectionTest" time="0.1"/>
</testsuite>`;
  const quiet = "\n12 tests completed, 1 failed\nThere were failing tests. See the report at: file:///ws/n1/build/reports/tests/test/index.html\n";
  // implement, implement (retry), critique → node-done.
  const adapter = new ExecAdapter([done(0.1), done(0.1), done(0.1)], {
    "./gradlew": [{ exitCode: 1, stdout: quiet }],
    grep: [{ exitCode: 0, stdout: "/ws/n1/build/test-results/test/TEST-com.toolshed.HoldsToFulfillProjectionTest.xml\n" }],
    cat: [{ exitCode: 0, stdout: xml }],
  });
  const s = pipelineWithCheck();
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) await c.tick();
  const feedback = adapter.requests[1]?.context.facts["lastValidateFailure"] ?? "";
  assert.match(feedback, /^\.\/gradlew test --quiet exited 1:\nFAILED com\.toolshed\.HoldsToFulfillProjectionTest\.fulfilled hold leaves the list\(\): expected:<0> but was:<1>\n/);
  assert.match(feedback, /12 tests completed, 1 failed/);
  assert.match(feedback, /full output: \/ev\/n1\/validate-g0r0\.log$/);
  assert.equal(adapter.evidence.length, 1);
  assert.match(adapter.evidence[0]!.content, /^\$ \.\/gradlew test --quiet\nexit 1\n/);
  assert.match(adapter.evidence[0]!.content, /See the report at/);
  const check = ledger.events.map((e) => e.event).find((e) => e.kind === "check");
  assert.ok(check && check.kind === "check" && /FAILED com\.toolshed/.test(check.detail) && /full output:/.test(check.detail));
});

test("testResultDirs: gradle report path, explicit dir, and the bare summary fallback", async () => {
  const { testResultDirs } = await import("./controller.js");
  assert.deepEqual(testResultDirs("See the report at: file:///r/build/reports/tests/test/index.html"), ["/r/build/test-results/test"]);
  assert.deepEqual(testResultDirs("wrote /r/build/test-results/integrationTest/TEST-x.xml"), ["/r/build/test-results/integrationTest/TEST-x.xml".replace("/TEST-x.xml", "")]);
  assert.deepEqual(testResultDirs("3 tests completed, 1 failed"), ["build/test-results"]);
  assert.deepEqual(testResultDirs("BUILD FAILED"), []);
});

test("junitFailureLines: failures and errors, unescaped, self-closing passes skipped", async () => {
  const { junitFailureLines } = await import("./controller.js");
  const lines = junitFailureLines(`<testsuite>
  <testcase name="a()" classname="C"><failure message="x &amp;&amp; y &quot;q&quot;"/></testcase>
  <testcase name="b()" classname="C"/>
  <testcase name="c()" classname="D"><error message="boom" type="E">trace</error></testcase>
  <testcase name="d()" classname="D"><failure type="E">no message</failure></testcase>
</testsuite>`);
  assert.deepEqual(lines, ['FAILED C.a(): x && y "q"', "FAILED D.c(): boom", "FAILED D.d()"]);
});

test("retryUnrelated: a failure naming only tests outside the node's diff is re-run once, and a passing re-run spends no round", async () => {
  const xml = `<testsuite name="com.toolshed.placehold.PlaceHoldEndpointTest" tests="1" failures="0" errors="1">
  <testcase name="initializationError" classname="com.toolshed.placehold.PlaceHoldEndpointTest" time="0">
    <error message="ConditionTimeoutException: Axon Server container" type="E">trace</error>
  </testcase>
</testsuite>`;
  const quiet = "\n975 tests completed, 1 failed\nSee the report at: file:///ws/n1/build/reports/tests/test/index.html\nBUILD FAILED in 20m 45s\n";
  // implement, critique → node-done; the second gradlew call passes.
  const adapter = new ExecAdapter([done(0.1), done(0.1)], {
    "./gradlew": [{ exitCode: 1, stdout: quiet }, { exitCode: 0, stdout: "" }],
    grep: [{ exitCode: 0, stdout: "/ws/n1/build/test-results/test/TEST-com.toolshed.placehold.PlaceHoldEndpointTest.xml\n" }],
    cat: [{ exitCode: 0, stdout: xml }],
    git: [{ exitCode: 0, stdout: "src/main/kotlin/com/toolshed/myaccount/MyAccountProjection.kt\nsrc/test/kotlin/com/toolshed/myaccount/MyAccountProjectionTest.kt\n" }],
  });
  const s = pipelineWithCheck();
  const validate = s.pipeline.steps.find((st) => st.id === "validate")!;
  assert.equal(validate.kind, "check");
  if (validate.kind === "check") validate.retryUnrelated = 1;
  const ledger = new MemLedger();
  const logs: string[] = [];
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: (l) => logs.push(l) });
  await c.plan();
  for (let i = 0; i < 12; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.equal(adapter.requests.length, 2, "implement and critique only: no retry round was spent");
  assert.equal(ledger.nodes.get("n1")!.rounds, undefined);
  assert.ok(logs.some((l) => /check validate failed on 1 failing test\(s\) outside this node's diff: com\.toolshed\.placehold\.PlaceHoldEndpointTest\.initializationError; re-running \(1\/1\)/.test(l)), logs.join("\n"));
  assert.deepEqual(adapter.evidence.map((e) => e.name), ["validate-g0r0-try1.log"], "the first attempt's output is still filed");
  const check = ledger.events.map((e) => e.event).find((e) => e.kind === "check");
  assert.ok(check && check.kind === "check" && check.pass && /re-running \(1\/1\)/.test(check.detail));
  assert.ok(typeof check.ms === "number" && check.ms >= 0, "how long the commands ran is on the record");
  assert.deepEqual(ledger.events.map((e) => e.event).filter((e) => e.kind === "flaked"), [
    { kind: "flaked", nodeKey: "n1", stepId: "validate", command: "./gradlew test --quiet", tests: ["com.toolshed.placehold.PlaceHoldEndpointTest.initializationError"], evidence: "/ev/n1/validate-g0r0-try1.log" },
  ], "failed, nothing changed, passed: the flake is written down as a fact");
  assert.deepEqual(flakyTests(ledger.events).map((f) => [f.test, f.times, f.nodes]), [["com.toolshed.placehold.PlaceHoldEndpointTest.initializationError", 1, ["n1"]]]);
});

test("flaked: a re-run that fails again is a failure and records no flake", async () => {
  const xml = `<testsuite name="com.toolshed.placehold.PlaceHoldEndpointTest" tests="1" failures="0" errors="1">
  <testcase name="initializationError" classname="com.toolshed.placehold.PlaceHoldEndpointTest" time="0">
    <error message="ConditionTimeoutException" type="E">trace</error>
  </testcase>
</testsuite>`;
  const quiet = "\n975 tests completed, 1 failed\nSee the report at: file:///ws/n1/build/reports/tests/test/index.html\nBUILD FAILED in 20m 45s\n";
  const adapter = new ExecAdapter([done(0.1)], {
    "./gradlew": [{ exitCode: 1, stdout: quiet }, { exitCode: 1, stdout: quiet }],
    grep: [{ exitCode: 0, stdout: "/ws/n1/build/test-results/test/TEST-com.toolshed.placehold.PlaceHoldEndpointTest.xml\n" }],
    cat: [{ exitCode: 0, stdout: xml }],
    git: [{ exitCode: 0, stdout: "src/main/kotlin/com/toolshed/myaccount/MyAccountProjection.kt\n" }],
  });
  const s = pipelineWithCheck();
  const validate = s.pipeline.steps.find((st) => st.id === "validate")!;
  if (validate.kind === "check") { validate.retryUnrelated = 1; validate.on = { done: "node-done", failed: "escalate" }; }
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) await c.tick();
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  assert.deepEqual(ledger.events.filter((e) => e.event.kind === "flaked"), []);
});

test("flakyTests: counted per test across nodes, most often first, from flaked events only", () => {
  const at = (n: number) => `2026-12-13T00:00:0${n}.000Z`;
  const events: LedgerEventRecord[] = [
    { at: at(1), event: { kind: "flaked", nodeKey: "a", stepId: "validate", command: "./gradlew test", tests: ["T.one", "T.two"], evidence: "/e/a-try1.log" } },
    { at: at(2), event: { kind: "check", nodeKey: "a", stepId: "validate", pass: false, detail: "T.three failed" } },
    { at: at(3), event: { kind: "flaked", nodeKey: "b", stepId: "validate", command: "./gradlew test", tests: ["T.two"] } },
    { at: at(4), event: { kind: "flaked", nodeKey: "a", stepId: "validate", command: "./gradlew test", tests: ["T.two"], evidence: "/e/a-try2.log" } },
  ];
  assert.deepEqual(flakyTests(events), [
    { test: "T.two", times: 3, nodes: ["a", "b"], lastAt: at(4), evidence: "/e/a-try2.log" },
    { test: "T.one", times: 1, nodes: ["a"], lastAt: at(1), evidence: "/e/a-try1.log" },
  ]);
  assert.deepEqual(flakyTests([]), []);
});

test("retryUnrelated: a failure that names a test the diff touches is routed as failed at once", async () => {
  const xml = `<testsuite><testcase name="t()" classname="com.toolshed.myaccount.MyAccountProjectionTest"><failure message="nope"/></testcase></testsuite>`;
  const quiet = "\n3 tests completed, 1 failed\n";
  const adapter = new ExecAdapter([done(0.1), done(0.1), done(0.1)], {
    "./gradlew": [{ exitCode: 1, stdout: quiet }, { exitCode: 0, stdout: "" }],
    grep: [{ exitCode: 0, stdout: "build/test-results/TEST-x.xml\n" }],
    cat: [{ exitCode: 0, stdout: xml }],
    git: [{ exitCode: 0, stdout: "src/main/kotlin/com/toolshed/myaccount/MyAccountProjection.kt\n" }],
  });
  const s = pipelineWithCheck();
  const validate = s.pipeline.steps.find((st) => st.id === "validate")!;
  if (validate.kind === "check") validate.retryUnrelated = 1;
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 14; i++) await c.tick();
  assert.equal(adapter.requests.length, 3, "implement, implement (retry), critique");
  assert.deepEqual(ledger.nodes.get("n1")!.rounds, { "validate->implement": 1 });
  assert.match(adapter.requests[1]?.context.facts["lastValidateFailure"] ?? "", /FAILED com\.toolshed\.myaccount\.MyAccountProjectionTest\.t\(\): nope/);
});

test("ktlint: the report file is read and its findings ride into the feedback as KTLINT lines", async () => {
  const out = "\nFAILURE: Build failed with an exception.\n* What went wrong:\nExecution failed for task ':ktlintMainSourceSetCheck'.\n   > KtLint found code style violations. Please see the following reports:\n     - /ws/n1/build/reports/ktlint/ktlintMainSourceSetCheck/ktlintMainSourceSetCheck.txt\n";
  const report = "\x1b[90msrc/main/kotlin/com/toolshed/toolinventory/\x1b[0mToolInventoryProjection.kt\x1b[90m:\x1b[0m38\x1b[90m:22:\x1b[0m Newline expected after opening brace \x1b[90m(standard:function-literal)\x1b[0m\n\nSummary error count (descending) by rule:\n  standard:function-literal: 1\n";
  const adapter = new ExecAdapter([done(0.1), done(0.1), done(0.1)], {
    "./gradlew": [{ exitCode: 1, stdout: out }],
    cat: [{ exitCode: 0, stdout: report }],
  });
  const s = pipelineWithCheck();
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) await c.tick();
  const feedback = adapter.requests[1]?.context.facts["lastValidateFailure"] ?? "";
  assert.match(feedback, /^\.\/gradlew test --quiet exited 1:\nKTLINT src\/main\/kotlin\/com\/toolshed\/toolinventory\/ToolInventoryProjection\.kt:38:22: Newline expected after opening brace \(standard:function-literal\)\n/);
  assert.doesNotMatch(feedback, /\x1b/);
});

test("ktlintReportFiles / ktlintReportLines / failuresUnrelatedToDiff", async () => {
  const { ktlintReportFiles, ktlintReportLines, failuresUnrelatedToDiff } = await import("./controller.js");
  assert.deepEqual(ktlintReportFiles("reports:\n - /r/build/reports/ktlint/ktlintTestSourceSetCheck/ktlintTestSourceSetCheck.txt\n - file:///r/build/reports/ktlint/a/a.txt"), [
    "/r/build/reports/ktlint/ktlintTestSourceSetCheck/ktlintTestSourceSetCheck.txt",
    "/r/build/reports/ktlint/a/a.txt",
  ]);
  assert.deepEqual(ktlintReportFiles("BUILD FAILED"), []);
  assert.deepEqual(ktlintReportLines("A.kt:1:2: msg (standard:x)\nnot a finding\nb/B.kts:3:4: other\n"), ["KTLINT A.kt:1:2: msg (standard:x)", "KTLINT b/B.kts:3:4: other"]);
  const far = ["FAILED com.toolshed.placehold.PlaceHoldEndpointTest.initializationError: timeout"];
  const diff = ["src/main/kotlin/com/toolshed/myaccount/MyAccountProjection.kt"];
  assert.equal(failuresUnrelatedToDiff(far, diff), true);
  assert.equal(failuresUnrelatedToDiff(["FAILED com.toolshed.myaccount.MyAccountProjectionTest.t(): x"], diff), false, "same package as the diff");
  assert.equal(failuresUnrelatedToDiff(["FAILED com.other.MyAccountProjection.t(): x"], diff), false, "same simple name as a changed file");
  assert.equal(failuresUnrelatedToDiff(["FAILED com.toolshed.placehold.Outer$Inner.t(): x"], diff), true, "nested class uses the outer file");
  assert.equal(failuresUnrelatedToDiff([], diff), false, "no named test: the failure is the node's");
  assert.equal(failuresUnrelatedToDiff(far, []), false, "no diff: nothing to compare against");
});

function pipelineWithJudge(): EngagementSpec {
  const s = spec({ perNodeUsd: 50 });
  s.roles["judge"] = { adapter: "fake", model: "haiku" };
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "roles/implementer.md", produces: ["report"], on: { done: "judge", failed: "implement", blocked: "escalate" } },
    { id: "judge", kind: "judge", role: "judge", contractRef: "roles/judge.md", rubrics: ["slice-doc-quality"], rubricRefs: ["/r/rubrics/slice-doc-quality.md"], on: { done: "node-done" } },
  ];
  return s;
}

test("judge: a read-only task scores the rubric, the typed verdict is recorded, and on.done is taken", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "percheron-judge-"));
  const verdictPath = join(dir, "verdict.md");
  await writeFile(verdictPath, 'Scored.\n```json\n{"rubric":"slice-doc-quality","criteria":[{"id":"fields","score":1,"evidence":"Row.kt:3"},{"id":"scenarios","score":0.5,"note":"one missing"},{"id":"observability","score":0}],"summary":"two gaps"}\n```\n');
  const judged: TaskResult = { exit: "done", artifacts: [{ kind: "verdict", ref: verdictPath }], spend: { usd: 0.05 } };
  const adapter = new ScriptedAdapter([done(0.1), judged]);
  const ledger = new MemLedger();
  const logs: string[] = [];
  const c = new Controller(pipelineWithJudge(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: (l) => logs.push(l) });
  await c.plan();
  for (let i = 0; i < 8; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  const req = adapter.requests[1]!;
  assert.equal(req.role, "judge");
  assert.equal(req.model, "haiku");
  assert.equal(req.readOnly, true);
  assert.deepEqual(req.produces, ["verdict"]);
  assert.ok(req.context.briefRefs.includes("/r/rubrics/slice-doc-quality.md"), "the rubric file is in the judge's reading list");
  assert.equal(req.context.facts["rubrics"], "slice-doc-quality");
  const ev = ledger.events.map((e) => e.event).find((e) => e.kind === "judged");
  assert.ok(ev && ev.kind === "judged");
  assert.deepEqual(ev.rubrics, ["slice-doc-quality"]);
  assert.equal(ev.verdict?.criteria.length, 3);
  assert.equal(ev.verdict?.criteria[1]?.score, 0.5);
  assert.match(ev.detail, /^slice-doc-quality: 2\/3 criteria met, mean 0\.50: two gaps$/);
  assert.equal(ledger.nodes.get("n1")!.refs["verdict:judge"], verdictPath);
  assert.ok(logs.some((l) => /n1: judged judge: slice-doc-quality: 2\/3 criteria met/.test(l)));
  assert.equal((ledger.nodes.get("n1")!.spend.usd ?? 0).toFixed(2), "0.15", "the judge's spend counts against the node");
});

test("judge: a failed judge task, or a missing or malformed verdict, records no verdict and still routes on.done", async () => {
  const adapter = new ScriptedAdapter([done(0.1), failed(0.02, ["max-turns: run stopped at 3 turns (limit 3)"])]);
  const ledger = new MemLedger();
  const c = new Controller(pipelineWithJudge(), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 8; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"], "advisory: the node is done regardless");
  assert.deepEqual((await c.summary()).escalated, []);
  const ev = ledger.events.map((e) => e.event).find((e) => e.kind === "judged");
  assert.ok(ev && ev.kind === "judged" && ev.verdict === null && /exited failed \(max-turns/.test(ev.detail));
  assert.equal(ledger.nodes.get("n1")!.rounds, undefined, "no round was spent");
});

test("parseJudgeVerdict: fenced or bare JSON, boolean scores, and rejection of the malformed", async () => {
  const { parseJudgeVerdict } = await import("./controller.js");
  assert.deepEqual(parseJudgeVerdict('{"rubric":"r","criteria":[{"id":"a","score":true},{"id":"b","score":0.25,"note":"n"}]}'), {
    rubric: "r",
    criteria: [{ id: "a", score: 1 }, { id: "b", score: 0.25, note: "n" }],
  });
  assert.equal(parseJudgeVerdict("no json here"), null);
  assert.equal(parseJudgeVerdict('{"rubric":"r","criteria":[{"id":"a","score":7}]}'), null, "score out of range");
  assert.equal(parseJudgeVerdict('{"rubric":"r","criteria":[{"score":1}]}'), null, "criterion without id");
  assert.equal(parseJudgeVerdict('{"criteria":[]}'), null, "no rubric");
  assert.deepEqual(parseJudgeVerdict('text\n```json\n{"rubric":"x","criteria":[],"summary":"s"}\n```')?.summary, "s");
});

test("a check that names {base} is given the commit the branch left its base at, not the branch name", async () => {
  const seen: string[][] = [];
  class Recording extends ExecAdapter {
    override async exec(ws: WorkspaceRef, command: string[]) {
      seen.push(command);
      return super.exec(ws, command);
    }
  }
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const adapter = new Recording([done(0.1), done(0.1)], { git: [{ exitCode: 0, stdout: `${sha}\n` }, { exitCode: 0, stdout: "89abcdef0123456789abcdef0123456789abcdef\n" }] });
  const s = pipelineWithCheck();
  s.pipeline.steps[1] = { id: "validate", kind: "check", run: [["sh", "check.sh", "{key}", "{base}"]], on: { done: "critique", failed: "implement" } };
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.deepEqual(seen, [
    ["git", "rev-parse", "--quiet", "--verify", "main^{commit}"],
    ["git", "merge-base", "HEAD", "main"],
    ["git", "rev-parse", "main"],
    ["sh", "check.sh", "n1", sha],
  ]);
  assert.equal(ledger.nodes.get("n1")?.refs["baseRevision"], sha);
});

test("a sign-off gate is cleared only by a named person, and the name reaches the steps after it", async () => {
  const seen: string[][] = [];
  class Recording extends ExecAdapter {
    override async exec(ws: WorkspaceRef, command: string[]) {
      seen.push(command);
      return super.exec(ws, command);
    }
  }
  const adapter = new Recording([done(0.1)], {});
  const s = spec({ perNodeUsd: 50 });
  s.work.transitions = { onGateParked: "awaiting-merge", onGateCleared: "merged" };
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "roles/implementer.md", produces: ["report"], on: { done: "sign", failed: "escalate", blocked: "escalate" } },
    { id: "sign", kind: "human", gate: { summary: "ratify the slice" }, acceptance: { observer: "sign-off", candidateRef: "", verdicts: ["signed"] }, on: { done: "ratify", failed: "escalate" } },
    { id: "ratify", kind: "check", run: [["em", "slice", "ratify", "m.em", "{key}", "--by", "{signedBy}"]], on: { done: "node-done", failed: "escalate" } },
  ];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 8; i++) await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"], "no number of ticks clears it");
  assert.deepEqual(await c.awaitingSignOff(), [{ nodeKey: "n1", stepId: "sign", summary: "ratify the slice" }]);
  assert.ok(!ledger.events.some((e) => e.event.kind === "exited" && e.event.stepId.startsWith("business:")), "a sign-off is not the delivery gate: no business transition");

  await assert.rejects(c.acceptGates(["n1"], " "), /names the person/);
  await assert.rejects(c.acceptGates(["n1", "nope"], "Mike Key"), /"nope" is not a node/);
  assert.ok(ledger.nodes.get("n1")?.parked, "a batch with a mistake changes nothing");

  assert.deepEqual(await c.acceptGates(["n1"], "Mike Key", { note: "walked it" }), ["n1"]);
  const cleared = ledger.events.map((e) => e.event).find((e) => e.kind === "gate-cleared");
  assert.deepEqual(cleared && cleared.kind === "gate-cleared" && cleared.evidence, [{ kind: "report", ref: "human/Mike Key", summary: "signed off by Mike Key: walked it" }]);
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.deepEqual(seen.at(-1), ["em", "slice", "ratify", "m.em", "n1", "--by", "Mike Key"]);
  await assert.rejects(c.acceptGates(["n1"], "Mike Key"), /not parked at a gate/);
});

test("a decisions-ruled gate stays parked until every decision the node made has a ruling", async () => {
  const adapter = new ExecAdapter([done(0.1)], {});
  const s = spec({ perNodeUsd: 50 });
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "roles/implementer.md", produces: ["report"], on: { done: "rulings", failed: "escalate", blocked: "escalate" } },
    { id: "rulings", kind: "human", gate: { summary: "rule on this node's decisions" }, acceptance: { observer: "decisions-ruled", candidateRef: "", verdicts: ["ruled"] }, on: { done: "node-done", failed: "escalate" } },
  ];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 4; i++) await c.tick();
  // The node made one decision (put on the ledger directly: the scripted adapter writes no artifact).
  await ledger.append({
    kind: "decided",
    nodeKey: "n1",
    stepId: "implement",
    decisions: [{
      ref: { kind: "decision", id: "t/n1/size", version: "1" }, class: "sizing", scope: { level: "node", ref: { kind: "node", id: "t/n1" } },
      question: "How big?", options: [{ id: "s", text: "small" }, { id: "l", text: "large" }], choice: "s", basis: [{ cite: "ask.md:3" }],
      confidence: "medium", reversibility: "cheap", claimedDependents: [], madeBy: { role: "implementer", run: { kind: "run", id: "r" } }, decidedAt: "2026-11-12T00:00:00Z",
    }],
  });
  ledger.nodes.get("n1")!.parked = { gateStepId: "rulings", since: "2026-11-12T00:00:00Z" };
  ledger.nodes.get("n1")!.stepId = "rulings";
  delete ledger.nodes.get("n1")!.terminal;
  for (let i = 0; i < 4; i++) await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"], "an unruled decision keeps the gate shut");
  await c.rule("t/n1/size", { outcome: "confirm" });
  for (let i = 0; i < 3; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
});

test("escalateOn: a check that exits with a listed code escalates at once, spends no round, and retry runs the step again with no agent task", async () => {
  const adapter = new ScriptedAdapter([done(0.1)]);
  let code = 78;
  const ran: string[] = [];
  adapter.exec = async (_ws, cmd) => {
    ran.push(cmd.join(" "));
    return cmd[0] === "plan" ? { exitCode: code, stdout: code ? "FAILED no AWS credentials in the controller's environment\n" : "", stderr: "", durationMs: 0 } : { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  };
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "plan", failed: "escalate" } },
    { id: "plan", kind: "check", run: [["plan", "{key}"]], escalateOn: [78], on: { done: "node-done", failed: "implement" } },
  ];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 8; i++) { await c.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  assert.equal(adapter.requests.length, 1, "the writer is not sent back for a failure it cannot fix");
  const n1 = ledger.nodes.get("n1")!;
  assert.equal(n1.escalatedAt, "plan");
  assert.equal(n1.round, 0, "no round is spent");
  assert.equal(n1.refs["lastCheckFailure"], undefined, "the output is not kept as feedback for the agent");
  const escalated = ledger.events.map((e) => e.event).find((e) => e.kind === "escalated");
  assert.match(escalated?.kind === "escalated" ? escalated.summary : "", /check plan: plan n1 exited 78.*no AWS credentials.*percheron retry/);

  await assert.rejects(c.retry("ghost", "x"), /not a node/);
  code = 0; // the person fixed the cause
  assert.equal(await c.retry("n1", "signed in again"), "plan");
  const reopened = ledger.events.map((e) => e.event).filter((e) => e.kind === "reopened").at(-1);
  assert.deepEqual(reopened, { kind: "reopened", nodeKey: "n1", summary: "signed in again", stepId: "plan", by: { kind: "actor", id: "human/operator" } });
  for (let i = 0; i < 3; i++) { await c.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.equal(adapter.requests.length, 1, "retry starts no agent task");
  assert.equal(ran.filter((r) => r === "plan n1").length, 2);
  await assert.rejects(c.retry("n1", "again"), /not escalated/);
});

test("escalateOn: any other exit code still takes on.failed", async () => {
  const adapter = new ScriptedAdapter([done(0.1), done(0.1)]);
  let calls = 0;
  adapter.exec = async (_ws, cmd) => (cmd[0] === "plan" && calls++ === 0 ? { exitCode: 1, stdout: "FAILED terraform validate\n", stderr: "", durationMs: 0 } : { exitCode: cmd[0] === "plan" ? 0 : 1, stdout: "", stderr: "", durationMs: 0 });
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "plan", failed: "escalate" } },
    { id: "plan", kind: "check", run: [["plan"]], escalateOn: [78], on: { done: "node-done", failed: "implement" } },
  ];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) { await c.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.equal(adapter.requests.length, 2, "an ordinary failure goes back to the writer");
});

test("retry: a node that escalated before it started has no step to go back to", async () => {
  const gap: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: { state: "gap" } }], derivedFrom: { id: "fake", version: "0" } }) };
  const ledger = new MemLedger();
  const c = new Controller(spec(undefined), { provider: gap, adapters: { fake: new ScriptedAdapter([]) }, observers: {}, ledger, log: () => {} });
  await c.plan();
  await c.tick();
  await assert.rejects(c.retry("n1", "x"), /no step to go back to.*percheron reopen/);
});

test("runUntilSettled returns when every pending node waits behind an escalated or parked one", async () => {
  // a escalates; b depends on a; c depends on b; d parks at a gate; e depends on d.
  const chain: Provider<unknown> = {
    ...provider,
    deriveGraph: async () => ({
      nodes: [
        { key: "a", dependsOn: [], meta: {} },
        { key: "b", dependsOn: ["a"], meta: {} },
        { key: "c", dependsOn: ["b"], meta: {} },
        { key: "d", dependsOn: [], meta: {} },
        { key: "e", dependsOn: ["d"], meta: {} },
      ],
      derivedFrom: { id: "fake", version: "0" },
    }),
  };
  class ByNode extends ScriptedAdapter {
    override async createTask(request: TaskRequest): Promise<TaskRef> {
      this.results.push(request.idempotencyKey.includes("/a/") ? { exit: "blocked", artifacts: [], spend: { usd: 0.1 } } : done(0.1));
      return super.createTask(request);
    }
  }
  const adapter = new ByNode([]);
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "gate", failed: "escalate", blocked: "escalate" } },
    { id: "gate", kind: "human", gate: { summary: "sign" }, acceptance: { observer: "sign-off", candidateRef: "", verdicts: [] }, on: { done: "node-done", failed: "escalate" } },
  ];
  const lines: string[] = [];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: chain, adapters: { fake: adapter }, observers: {}, ledger, log: (l) => lines.push(l) });
  await c.plan();
  const summary = await c.runUntilSettled({ pollMs: 1, maxTicks: 40 });
  assert.deepEqual(summary.escalated, ["a"]);
  assert.deepEqual(summary.parked, ["d"]);
  assert.deepEqual(summary.pending, ["b", "c", "e"]);
  const stop = lines.find((l) => l.startsWith("stopping:"));
  assert.ok(stop, `the controller says why it stopped (ran to the tick limit instead?)\n${lines.join("\n")}`);
  assert.match(stop, /b waits behind a \(escalated\); c waits behind a \(escalated\); e waits behind d \(parked\)/);
});

test("a pr-merged gate with no pull request asks the adapter to open one; a refusal escalates and retry tries again", async () => {
  const withBranch: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", title: "Node one", dependsOn: [], meta: { branch: "work/n1", base: "trunk" } }], derivedFrom: { id: "fake", version: "0" } }) };
  const adapter = new ScriptedAdapter([done(0.1)]) as ScriptedAdapter & { openPullRequest: NonNullable<Adapter["openPullRequest"]> };
  const asked: Array<{ branch: string; base: string; title: string }> = [];
  let refuse = true;
  adapter.openPullRequest = async (_k, r) => {
    asked.push({ branch: r.branch, base: r.base, title: r.title });
    if (refuse) throw new Error("GitHub answered 403");
    return "https://github.com/acme/widgets/pull/7";
  };
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "merge", failed: "escalate" } },
    { id: "merge", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "pr-merged", candidateRef: "pr", verdicts: ["merged"] }, on: { done: "node-done", failed: "escalate" } },
  ];
  const seen: string[] = [];
  const observer = { id: "pr-merged", check: async (a: { candidate: string }) => { seen.push(a.candidate); return { satisfied: true, evidence: [] }; } };
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: withBranch, adapters: { fake: adapter }, observers: { "pr-merged": observer }, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 5; i++) await c.tick();
  assert.deepEqual((await c.summary()).escalated, ["n1"], "no pull request, no gate: a person has to look");
  assert.equal(ledger.nodes.get("n1")!.escalatedAt, "merge");
  refuse = false;
  await c.retry("n1", "token fixed");
  await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"]);
  assert.equal(ledger.nodes.get("n1")!.refs["pr"], "https://github.com/acme/widgets/pull/7");
  assert.deepEqual(asked.at(-1), { branch: "work/n1", base: "trunk", title: "Node one" });
  await c.tick();
  assert.deepEqual(seen, ["https://github.com/acme/widgets/pull/7"], "the gate observes the pull request it opened");
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.equal(asked.length, 2, "an existing pull request is not asked for again");
  const opened = ledger.events.map((e) => e.event).filter((e) => e.kind === "pr-opened");
  assert.deepEqual(opened, [{ kind: "pr-opened", nodeKey: "n1", stepId: "merge", url: "https://github.com/acme/widgets/pull/7", pullRequest: { kind: "pullRequest", id: "github/acme/widgets/pull/7" } }]);
});

test("a dispatch says who ran and where in the node's life; its exit names the same run, what it cost, what the agent said and the commit it left", async () => {
  const s = spec(undefined);
  s.roles["implementer"] = { adapter: "fake", model: "sonnet" };
  const commit = { kind: "commit" as const, id: "github/acme/widgets/commit/abc", version: "abc" };
  const adapter = new ScriptedAdapter([failed(0.4, ["max-turns: stopped"]), { ...done(0.6), summary: "did the thing", commit }]);
  const { ledger } = await run(s, adapter);
  const events = ledger.events.map((e) => e.event);
  const dispatched = events.filter((e) => e.kind === "dispatched");
  const exited = events.filter((e) => e.kind === "exited");
  assert.deepEqual(
    dispatched.map((d) => ({ run: d.run, role: d.role, model: d.model, round: d.round, generation: d.generation })),
    [
      { run: { kind: "run", id: "t/n1/implement/r0" }, role: "implementer", model: "sonnet", round: 0, generation: 0 },
      { run: { kind: "run", id: "t/n1/implement/r1" }, role: "implementer", model: "sonnet", round: 1, generation: 0 },
    ],
  );
  assert.deepEqual(exited[0], {
    kind: "exited", nodeKey: "n1", stepId: "implement", exit: "failed", artifacts: [],
    task: { adapterId: "fake", id: "1" }, run: { kind: "run", id: "t/n1/implement/r0" }, spend: { usd: 0.4 }, violations: ["max-turns: stopped"],
  });
  assert.deepEqual(exited[1], {
    kind: "exited", nodeKey: "n1", stepId: "implement", exit: "done", artifacts: [{ kind: "report", ref: "/dev/null" }],
    task: { adapterId: "fake", id: "2" }, run: { kind: "run", id: "t/n1/implement/r1" }, spend: { usd: 0.6 }, summary: "did the thing", commit,
  });
});

test("an exit the controller demotes keeps what the adapter reported", async () => {
  // The task says done and leaves no report: the controller's verdict is failed.
  const adapter = new ScriptedAdapter([{ exit: "done", artifacts: [], spend: {} }, done(0.1)]);
  const { ledger } = await run(spec(undefined), adapter);
  const first = ledger.events.map((e) => e.event).find((e) => e.kind === "exited");
  assert.ok(first && first.kind === "exited");
  assert.equal(first.exit, "failed");
  assert.equal(first.reported, "done");
  assert.equal(first.spend, undefined, "nothing spent is not recorded as a spend of nothing");
});

test("the work graph and the settings are written down when a run starts, and again only when they change", async () => {
  const graph = { nodes: [{ key: "a", dependsOn: [], title: "A", group: "Stock the shed", meta: {} }, { key: "b", dependsOn: ["a"], meta: {} }], derivedFrom: { id: "fake", version: "0" } };
  const two: Provider<unknown> = { ...provider, deriveGraph: async () => structuredClone(graph) };
  const ledger = new MemLedger();
  const start = async (s: EngagementSpec) => {
    const c = new Controller(s, { provider: two, adapters: { fake: new ScriptedAdapter([done(0.1), done(0.1)]) }, observers: {}, ledger, log: () => {} });
    await c.plan();
    await c.tick();
    await c.tick();
  };
  const of = (kind: string) => ledger.events.map((e) => e.event).filter((e) => e.kind === kind);
  await start(spec(undefined));
  const derived = of("graph-derived");
  assert.equal(derived.length, 1);
  assert.ok(derived[0]!.kind === "graph-derived");
  assert.deepEqual(derived[0].nodes, [{ key: "a", dependsOn: [], title: "A", group: "Stock the shed" }, { key: "b", dependsOn: ["a"] }], "a node's group is recorded, and only where it has one");
  const configured = of("configured");
  assert.equal(configured.length, 1);
  assert.ok(configured[0]!.kind === "configured");
  assert.deepEqual(configured[0].roles, [{ role: "implementer", adapter: "fake" }]);
  assert.deepEqual(configured[0].steps, [{ id: "implement", kind: "agent", role: "implementer" }]);
  assert.equal(ledger.kinds().indexOf("graph-derived") < ledger.kinds().indexOf("dispatched"), true, "the plan is on the record before any work is");

  await start(spec(undefined));
  assert.equal(of("graph-derived").length, 1, "the same graph is not written twice");
  assert.equal(of("configured").length, 1, "nor the same settings");

  const changed = spec(undefined);
  changed.roles["implementer"] = { adapter: "fake", model: "opus" };
  graph.nodes.push({ key: "c", dependsOn: ["b"], meta: {} });
  await start(changed);
  assert.equal(of("graph-derived").length, 2);
  assert.equal(of("configured").length, 2);
});

test("the documents a node carries out are recorded with the graph, and a changed document is a changed plan", async () => {
  let version = "aaaa";
  const withSpec: Provider<unknown> = {
    ...provider,
    deriveGraph: async () => ({
      nodes: [{ key: "n1", dependsOn: [], meta: {}, specs: [{ ref: { kind: "spec" as const, id: "shed/n1", version }, title: "N1", path: "slices/n1.md", partOf: { kind: "spec" as const, id: "shed" } }] }],
      derivedFrom: { id: "fake", version: "0" },
    }),
  };
  const ledger = new MemLedger();
  const start = async () => {
    const c = new Controller(spec(undefined), { provider: withSpec, adapters: { fake: new ScriptedAdapter([done(0.1)]) }, observers: {}, ledger, log: () => {} });
    await c.plan();
    await c.tick();
  };
  await start();
  await start();
  const derived = () => ledger.events.map((e) => e.event).filter((e) => e.kind === "graph-derived");
  assert.equal(derived().length, 1);
  const first = derived()[0]!;
  assert.ok(first.kind === "graph-derived");
  assert.deepEqual(first.nodes[0]!.specs, [{ ref: { kind: "spec", id: "shed/n1", version: "aaaa" }, title: "N1", path: "slices/n1.md", partOf: { kind: "spec", id: "shed" } }]);
  version = "bbbb";
  await start();
  assert.equal(derived().length, 2, "the same nodes with a changed document are written down again");
});

test("a reopen names the person who did it", async () => {
  const s = spec(undefined);
  s.pipeline.guards = { maxRounds: 1, maxHops: 20 };
  const adapter = new ScriptedAdapter([failed(0.1), failed(0.1), done(0.1)]);
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  await c.reopen("n1", "try again", { by: "mikey" });
  const reopened = ledger.events.map((e) => e.event).filter((e) => e.kind === "reopened").at(-1);
  assert.deepEqual(reopened, { kind: "reopened", nodeKey: "n1", summary: "try again", by: { kind: "actor", id: "human/mikey" } });
});


/** An adapter whose workspace answers git: `head` is the commit it is on, `dirty` what is not committed. */
class GitAdapter extends ScriptedAdapter {
  head = "a".repeat(40);
  dirty = "";
  /** Called as each task is created, so a test can move the workspace between rounds. */
  onTask: (n: number) => void = () => {};
  override async createTask(request: TaskRequest): Promise<TaskRef> {
    const ref = await super.createTask(request);
    this.onTask(this.requests.length);
    return ref;
  }
  override async exec(_ws: WorkspaceRef, command: string[]) {
    const out = command.join(" ") === "git rev-parse HEAD" ? `${this.head}\n` : command[1] === "status" ? this.dirty : "";
    return { exitCode: 0, stdout: out, stderr: "", durationMs: 0 };
  }
}

test("noProgress: work sent back twice with no change to the workspace escalates instead of using up its rounds", async () => {
  const adapter = new GitAdapter([failed(0.1), failed(0.1), failed(0.1), failed(0.1)]);
  const { ledger, summary } = await run(spec(undefined), adapter, 10);
  assert.deepEqual(summary.escalated, ["n1"]);
  assert.equal(adapter.requests.length, 2, "the second identical failure is where it stops, with maxRounds at 5");
  const events = ledger.events.map((e) => e.event);
  const guard = events.find((e) => e.kind === "guard-exceeded");
  assert.ok(guard && guard.kind === "guard-exceeded");
  assert.equal(guard.exceeded.guard, "noProgress");
  assert.match(guard.exceeded.detail ?? "", /^implement->implement: sent back twice with no change to the workspace/);
  const escalated = events.find((e) => e.kind === "escalated");
  assert.ok(escalated && escalated.kind === "escalated");
  assert.match(escalated.summary, /^no progress on implement->implement/);
});

test("noProgress: a new commit, or an uncommitted change, between rounds is progress", async () => {
  const committed = new GitAdapter([failed(0.1), failed(0.1), failed(0.1), done(0.1)]);
  committed.onTask = (n) => { committed.head = String(n).repeat(40); };
  assert.deepEqual((await run(spec(undefined), committed, 10)).summary.done, ["n1"]);
  assert.equal(committed.requests.length, 4);

  const edited = new GitAdapter([failed(0.1), failed(0.1), done(0.1)]);
  edited.onTask = (n) => { edited.dirty = ` M file${n}.kt\n`; };
  assert.deepEqual((await run(spec(undefined), edited, 10)).summary.done, ["n1"]);
});

/** A workspace that answers git and a check: `tree` is its content, `changed` what differs since the last send-back, `check` what the check prints. */
class ChurnAdapter extends GitAdapter {
  tree = "b".repeat(40);
  changed: string[] = [];
  check = { exitCode: 1, stdout: "", stderr: "ls: docs/expected.md: No such file or directory" };
  override async exec(ws: WorkspaceRef, command: string[]) {
    const line = command.join(" ");
    if (line === "git rev-parse HEAD^{tree}") return { exitCode: 0, stdout: `${this.tree}\n`, stderr: "", durationMs: 0 };
    if (line.startsWith("git diff --name-only") && command.at(-1) === "HEAD") return { exitCode: 0, stdout: this.changed.join("\n"), stderr: "", durationMs: 0 };
    if (command[0] === "ls") return { ...this.check, durationMs: 0 };
    return super.exec(ws, command);
  }
}

function checked(): EngagementSpec {
  const s = spec(undefined);
  s.pipeline.steps[0]!.on = { done: "validate", failed: "escalate", blocked: "escalate" };
  s.pipeline.steps.push({ id: "validate", kind: "check", run: [["ls", "docs/expected.md"]], on: { done: "node-done", failed: "implement" } });
  return s;
}

test("noProgress: the same content committed again is no change", async () => {
  const adapter = new GitAdapter([failed(0.1), failed(0.1), failed(0.1), failed(0.1)]);
  const tree = "c".repeat(40);
  const exec = adapter.exec.bind(adapter);
  adapter.exec = async (ws, command) => command.join(" ") === "git rev-parse HEAD^{tree}" ? { exitCode: 0, stdout: `${tree}\n`, stderr: "", durationMs: 0 } : exec(ws, command);
  adapter.onTask = (n) => { adapter.head = String(n).repeat(40); };
  const { ledger, summary } = await run(spec(undefined), adapter, 10);
  assert.deepEqual(summary.escalated, ["n1"]);
  assert.equal(adapter.requests.length, 2, "a new commit of the same tree does not count as work");
  const guard = ledger.events.map((e) => e.event).find((e) => e.kind === "guard-exceeded");
  assert.ok(guard && guard.kind === "guard-exceeded" && guard.exceeded.guard === "noProgress");
});

test("noProgress: the same failure twice after a change that touched nothing it names escalates", async () => {
  const adapter = new ChurnAdapter([done(0.1), done(0.1), done(0.1), done(0.1)]);
  adapter.onTask = (n) => { adapter.head = String(n).repeat(40); adapter.tree = String(n + 4).repeat(40); adapter.changed = ["notes/run.md"]; };
  const { ledger, summary } = await run(checked(), adapter, 20);
  assert.deepEqual(summary.escalated, ["n1"]);
  assert.equal(adapter.requests.length, 2, "the agent rewrote its note twice; the third try is not made");
  const guard = ledger.events.map((e) => e.event).find((e) => e.kind === "guard-exceeded");
  assert.ok(guard && guard.kind === "guard-exceeded");
  assert.equal(guard.exceeded.guard, "noProgress");
  assert.match(guard.exceeded.detail ?? "", /^validate->implement: the same failure twice, and the change in between touched nothing it names; last failure: ls docs\/expected\.md exited 1/);
});

test("noProgress: the same failure after a change to the file it names, or a different failure, is still work", async () => {
  const s = checked();
  s.pipeline.guards = { maxRounds: 2, maxHops: 40 };
  const maxRounds = async (adapter: ChurnAdapter) => {
    const { ledger } = await run(s, adapter, 30);
    const guard = ledger.events.map((e) => e.event).find((e) => e.kind === "guard-exceeded");
    assert.ok(guard && guard.kind === "guard-exceeded");
    assert.equal(guard.exceeded.guard, "maxRounds");
    assert.equal(adapter.requests.length, 3);
  };
  const near = new ChurnAdapter([done(0.1), done(0.1), done(0.1)]);
  near.onTask = (n) => { near.head = String(n).repeat(40); near.tree = String(n + 4).repeat(40); near.changed = ["src/docs/expected.md"]; };
  await maxRounds(near);

  const moving = new ChurnAdapter([done(0.1), done(0.1), done(0.1)]);
  moving.onTask = (n) => { moving.head = String(n).repeat(40); moving.tree = String(n + 4).repeat(40); moving.changed = ["notes/run.md"]; moving.check = { ...moving.check, stderr: `expected.md: line ${n} is wrong` }; };
  await maxRounds(moving);
});

test("a failure's signature ignores how long it took and where its output went; its names are the files and test classes it mentions", async () => {
  const { failureSignature, failureNames, changeTouchesFailure } = await import("./controller.js");
  const a = "./gradlew test exited 1:\nFAILED dev.shed.AccountTest.rejects()\nBUILD FAILED in 1m 3s\n\nfull output: evidence/n1/validate-r1.log";
  const b = "./gradlew test exited 1:\nFAILED dev.shed.AccountTest.rejects()\nBUILD FAILED in 58s\n\nfull output: evidence/n1/validate-r2.log";
  assert.equal(failureSignature(a), failureSignature(b));
  assert.notEqual(failureSignature(a), failureSignature(a.replace("rejects", "accepts")));
  const names = failureNames(`${a}\nsee file:///ws/build/reports/index.html\nsrc/main/kotlin/dev/shed/Account.kt:14: unresolved`);
  assert.ok(names.includes("class:dev/shed/AccountTest"));
  assert.ok(names.includes("src/main/kotlin/dev/shed/Account.kt"));
  assert.deepEqual(failureNames("./gradlew test exited 1:\njava.lang.IllegalStateException: boom"), [], "a command and an exception name no file");
  assert.ok(!names.some((n) => n.includes("evidence/") || n.includes("index.html")));
  assert.equal(changeTouchesFailure(["class:dev/shed/AccountTest"], ["src/test/kotlin/dev/shed/AccountTest.kt"]), true);
  assert.equal(changeTouchesFailure(["class:dev/shed/AccountTest"], ["src/main/kotlin/dev/shed/Account.kt"]), true, "the same package");
  assert.equal(changeTouchesFailure(["class:dev/shed/AccountTest"], ["src/main/kotlin/dev/barn/Door.kt"]), false);
  assert.equal(changeTouchesFailure(["engagements/a-file-nobody-was-asked-for.md"], ["engagements/cloud-smoke-2026-11.md"]), false, "beside a named file is not the named file");
  assert.equal(changeTouchesFailure(["docs/expected.md"], ["notes/run.md"]), false);
  assert.equal(changeTouchesFailure(["docs/expected.md"], ["docs/expected.md"]), true);
});

test("noProgress: off lets maxRounds decide; a workspace that cannot say is never escalated on; a reopen starts fresh", async () => {
  const off = spec(undefined);
  off.pipeline.guards = { maxRounds: 2, maxHops: 20, noProgress: "off" };
  const a1 = new GitAdapter([failed(0.1), failed(0.1), failed(0.1), failed(0.1)]);
  const r1 = await run(off, a1, 10);
  assert.equal(a1.requests.length, 3, "three tries: the first and two loop-backs");
  const g1 = r1.ledger.events.map((e) => e.event).find((e) => e.kind === "guard-exceeded");
  assert.ok(g1 && g1.kind === "guard-exceeded" && g1.exceeded.guard === "maxRounds");

  // The plain scripted adapter's exec answers nothing: not a git checkout as far as the controller can tell.
  const blind = new ScriptedAdapter([failed(0.1), failed(0.1), done(0.1)]);
  assert.deepEqual((await run(spec(undefined), blind, 10)).summary.done, ["n1"]);

  const adapter = new GitAdapter([failed(0.1), failed(0.1), failed(0.1), done(0.1)]);
  const ledger = new MemLedger();
  const c = new Controller(spec(undefined), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual((await c.summary()).escalated, ["n1"]);
  await c.reopen("n1", "the cause was outside the work and is fixed", { by: "mikey" });
  assert.equal(ledger.nodes.get("n1")!.loopbacks, undefined);
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"], "after a person looked, the same workspace gets its two tries again");
});

const standingRule = (id: string, cls: string): Precedent => ({
  ref: { kind: "rule", id },
  class: cls,
  scope: { level: "engagement", ref: { kind: "engagement", id: id.split("/")[0]! } },
  statement: `rule ${id}`,
  turnedOn: [],
  support: { rulings: [], confirm: 0, overrule: 0, exception: 0 },
  authority: "standing",
  validFrom: "2026-01-01T00:00:00Z",
});

test("standing rules ratified in other engagements reach a task, for this engagement's classes only, and say where they are from", async () => {
  const s = spec(undefined);
  s.decisions = { classes: ["api-shape"] };
  const adapter = new ScriptedAdapter([done(0.1)]);
  const ledger = new MemLedger();
  const precedents = { standing: async () => [standingRule("shed/api-shape/1", "api-shape"), standingRule("shed/naming/1", "naming"), standingRule("t/api-shape/9", "api-shape")] };
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {}, precedents });
  await c.plan();
  for (let i = 0; i < 3; i++) await c.tick();
  const request = adapter.requests[0]!;
  assert.deepEqual(request.inputs?.precedents, [{ kind: "rule", id: "shed/api-shape/1" }], "another class's rule and this engagement's own are not taken from the graph");
  const handed = JSON.parse(request.context.facts["precedentsInForce"]!) as Array<Record<string, string>>;
  assert.deepEqual(handed, [{ id: "shed/api-shape/1", authority: "standing", class: "api-shape", statement: "rule shed/api-shape/1", from: "shed" }]);
  const dispatched = ledger.events.map((e) => e.event).find((e) => e.kind === "dispatched");
  assert.ok(dispatched && dispatched.kind === "dispatched");
  assert.deepEqual(dispatched.inputs?.precedents, [{ kind: "rule", id: "shed/api-shape/1" }], "what was handed over is on the record");
});

test("a graph that cannot answer stops nothing: the task is dispatched without the rules, and the reason is logged once", async () => {
  const adapter = new ScriptedAdapter([failed(0.1), done(0.1)]);
  const ledger = new MemLedger();
  const lines: string[] = [];
  const precedents = { standing: async (): Promise<Precedent[]> => { throw new Error("no graph database is configured or connected"); } };
  const c = new Controller(spec(undefined), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: (l) => lines.push(l), precedents });
  await c.plan();
  for (let i = 0; i < 5; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.equal(adapter.requests[0]!.inputs, undefined);
  assert.equal(lines.filter((l) => l.startsWith("precedents:")).length, 1);
});


/** Review and critique as a parallel group after implement, the shape the cloud rerun ran. */
function pipelineWithReview(): EngagementSpec {
  const s = spec(undefined);
  s.roles = { implementer: { adapter: "fake" }, reviewer: { adapter: "fake" }, critic: { adapter: "fake" } };
  const on = { done: "node-done" as const, failed: "implement", blocked: "escalate" as const };
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "review", failed: "implement", blocked: "escalate" } },
    { id: "review", kind: "agent", role: "reviewer", contractRef: "r.md", produces: ["report"], readOnly: true, parallelWith: ["critique"], on },
    { id: "critique", kind: "agent", role: "critic", contractRef: "c.md", produces: ["report"], readOnly: true, parallelWith: ["review"], on },
  ];
  return s;
}

test("a note given at reopen reaches every role that works on or judges the node, not only the one that redoes the work", async () => {
  // implement, then review and critique both fail, twice over: the node escalates on review->implement.
  const adapter = new ScriptedAdapter([done(0.1), failed(0.1), failed(0.1), done(0.1), done(0.1), done(0.1)]);
  const s = pipelineWithReview();
  s.pipeline.guards = { maxRounds: 0 + 1, maxHops: 20, noProgress: "off" };
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 4; i++) await c.tick();
  // Stop it where it stands (implement is under way again) and say something to the work.
  assert.equal((await c.summary()).done.length, 0);
  await c.reopen("n1", "owner ruling", { feedback: "sign-in is checked first, then input, then ownership", by: "mikey" });
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  const after = adapter.requests.slice(-3);
  assert.deepEqual(after.map((r) => r.role).sort(), ["critic", "implementer", "reviewer"]);
  for (const r of after) assert.equal(r.context.facts["humanNote"], "sign-in is checked first, then input, then ownership", `${r.role} was told`);
  assert.equal(adapter.requests[0]!.context.facts["humanNote"], undefined, "nobody was told before it was said");
});

test("reopen: a node that is under way can be reopened, and what was running on it is cancelled; a node that has not started cannot", async () => {
  class Slow extends ScriptedAdapter {
    cancelled: string[] = [];
    override async status(ref: TaskRef): Promise<TaskStatus> {
      return this.requests.length < 2 ? { state: "running" } : super.status(ref);
    }
    override async cancel(ref?: TaskRef) {
      if (ref) this.cancelled.push(ref.id);
    }
  }
  const adapter = new Slow([done(0.1), done(0.1)]);
  const ledger = new MemLedger();
  const c = new Controller(spec(undefined), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  await assert.rejects(c.reopen("n1", "too early"), /has not started; there is nothing to reopen/);
  await c.tick();
  await c.tick();
  assert.equal(ledger.nodes.get("n1")!.activeTask?.id, "1", "the first task is still running");
  await c.reopen("n1", "the owner has something to say", { feedback: "do it the other way" });
  assert.deepEqual(adapter.cancelled, ["1"]);
  assert.equal(ledger.nodes.get("n1")!.generation, 1);
  for (let i = 0; i < 4; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  assert.equal(adapter.requests[1]!.context.facts["humanNote"], "do it the other way");
});

test("reopen --update-base: the adapter merges the base first; a conflict is left for the agent by name; an adapter that cannot is refused and nothing changes", async () => {
  const withBranch: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: { branch: "work/n1", base: "trunk" } }], derivedFrom: { id: "fake", version: "0" } }) };
  type Based = ScriptedAdapter & { updateBase?: NonNullable<Adapter["updateBase"]> };
  const s = spec(undefined);
  s.pipeline.guards = { maxRounds: 1, maxHops: 20, noProgress: "off" };
  const escalated = async (adapter: Based) => {
    const ledger = new MemLedger();
    const c = new Controller(s, { provider: withBranch, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
    await c.plan();
    for (let i = 0; i < 6; i++) await c.tick();
    assert.deepEqual((await c.summary()).escalated, ["n1"]);
    return { c, ledger };
  };

  const plain: Based = new ScriptedAdapter([failed(0.1), failed(0.1)]);
  const refused = await escalated(plain);
  await assert.rejects(refused.c.reopen("n1", "base moved", { updateBase: true }), /the fake adapter cannot bring a base into a branch/);
  assert.equal(refused.ledger.nodes.get("n1")!.terminal, "escalated", "a refusal leaves the node as it was");

  const merging: Based = new ScriptedAdapter([failed(0.1), failed(0.1), done(0.1)]);
  const asked: Array<{ branch: string; base: string }> = [];
  merging.updateBase = async (_k, r) => { asked.push(r); return { from: "a".repeat(40), to: "b".repeat(40), merged: true }; };
  const ok = await escalated(merging);
  await ok.c.reopen("n1", "the document was corrected on the base", { updateBase: true });
  assert.deepEqual(asked, [{ branch: "work/n1", base: "trunk" }]);
  const kinds = ok.ledger.kinds();
  assert.equal(kinds.indexOf("base-updated") < kinds.lastIndexOf("reopened"), true);
  assert.deepEqual(ok.ledger.events.map((e) => e.event).find((e) => e.kind === "base-updated"), { kind: "base-updated", nodeKey: "n1", base: "trunk", from: "a".repeat(40), to: "b".repeat(40), merged: true });

  const conflicting: Based = new ScriptedAdapter([failed(0.1), failed(0.1), done(0.1)]);
  conflicting.updateBase = async () => ({ from: "a".repeat(40), to: "a".repeat(40), merged: false, conflicts: ["slices/n1.md"] });
  const hard = await escalated(conflicting);
  await hard.c.reopen("n1", "the document was corrected on the base", { updateBase: true });
  await hard.c.tick();
  await hard.c.tick();
  assert.match(conflicting.requests.at(-1)!.context.facts["lastValidateFailure"] ?? "", /merging it into your branch conflicts in: slices\/n1\.md\. Run `git merge origin\/trunk`/);
});

test("retry: a node put back at a step takes a place under maxConcurrent, and waits when the places are taken", async () => {
  const three: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: ["a", "b", "c"].map((key) => ({ key, dependsOn: [], meta: {} })), derivedFrom: { id: "fake", version: "0" } }) };
  class Checks extends ScriptedAdapter {
    running = 0;
    most = 0;
    release: Array<() => void> = [];
    pass = false;
    override async exec(_ws: WorkspaceRef, command: string[]) {
      if (command[0] !== "check") return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
      if (!this.pass) return { exitCode: 78, stdout: "", stderr: "no session", durationMs: 0 };
      this.running += 1;
      this.most = Math.max(this.most, this.running);
      await new Promise<void>((r) => this.release.push(r));
      this.running -= 1;
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
    }
  }
  const adapter = new Checks([done(0.1), done(0.1), done(0.1)]);
  const s = spec(undefined);
  s.scheduling = { maxConcurrent: 2 };
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "i.md", produces: ["report"], on: { done: "validate", failed: "escalate" } },
    { id: "validate", kind: "check", run: [["check"]], escalateOn: [78], on: { done: "node-done", failed: "implement" } },
  ];
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: three, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) { await c.tick(); await new Promise((r) => setTimeout(r, 2)); }
  assert.deepEqual((await c.summary()).escalated.sort(), ["a", "b", "c"], "the check could not run for any of them");
  adapter.pass = true;
  for (const k of ["a", "b", "c"]) await c.retry(k, "signed in again");
  for (let i = 0; i < 4; i++) { await c.tick(); await new Promise((r) => setTimeout(r, 2)); }
  assert.equal(adapter.most, 2, "three were put back; two run at once");
  assert.equal([...ledger.nodes.values()].filter((n) => n.waiting).length, 1);
  while (adapter.release.length || (await c.summary()).done.length < 3) {
    adapter.release.splice(0).forEach((r) => r());
    await new Promise((r) => setTimeout(r, 2));
    await c.tick();
  }
  assert.equal(adapter.most, 2);
  assert.deepEqual((await c.summary()).done.sort(), ["a", "b", "c"]);
});

/** A workspace with one Kotlin file changed on its branch. */
class KotlinAdapter extends ScriptedAdapter {
  head = "f".repeat(40);
  source = "package shed\n\nclass Door {\n    fun open() {\n        println(1)\n    }\n\n    fun close() {}\n}\n";
  asked: string[][] = [];
  override async exec(_ws: WorkspaceRef, command: string[]) {
    this.asked.push(command);
    const line = command.join(" ");
    const out = line === "git rev-parse HEAD" ? `${this.head}\n`
      : line.startsWith("git diff --unified=0") ? "--- a/src/Door.kt\n+++ b/src/Door.kt\n@@ -5 +5 @@\n"
      : line === "git show HEAD:src/Door.kt" ? this.source
      : "";
    return { exitCode: 0, stdout: out, stderr: "", durationMs: 0 };
  }
}

test("symbols: a finished node's touched declarations are recorded, under the commit and repository the adapter named", async () => {
  const s = spec(undefined);
  s.pipeline.guards = { maxRounds: 5, maxHops: 20, noProgress: "off" };
  s.symbols = { languages: ["kotlin"] };
  const adapter = new KotlinAdapter([{ ...done(0.1), commit: { kind: "commit", id: `github/o/r/commit/${"f".repeat(40)}`, version: "f".repeat(40) } }]);
  const { ledger, summary } = await run(s, adapter);
  assert.deepEqual(summary.done, ["n1"]);
  const event = ledger.events.map((e) => e.event).find((e) => e.kind === "symbols-touched");
  assert.ok(event && event.kind === "symbols-touched");
  assert.deepEqual(event, {
    kind: "symbols-touched", nodeKey: "n1", language: "kotlin", base: "main",
    commit: { kind: "commit", id: `github/o/r/commit/${"f".repeat(40)}`, version: "f".repeat(40) },
    repo: { kind: "repo", id: "github/o/r" },
    files: 1,
    symbols: [{ ref: { kind: "symbol", id: "github/o/r/shed/Door#open()." }, name: "open", kind: "function", path: "src/Door.kt", lines: [4, 6], within: { kind: "symbol", id: "github/o/r/shed/Door#" } }],
  });
  assert.ok(adapter.asked.some((c) => c.join(" ") === "git diff --unified=0 --merge-base main -- *.kt"));
});

test("a base the workspace knows only as origin/<base> is read under that name: the pin, the node's diff and its symbols", async () => {
  // A sandbox's clone has a local branch for the default branch alone. A feature-branch base is there as origin/<base>.
  const based: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: { base: "feature/x" } }], derivedFrom: { id: "fake", version: "0" } }) };
  class Remote extends KotlinAdapter {
    override async exec(ws: WorkspaceRef, command: string[]) {
      if (command.slice(0, 4).join(" ") === "git rev-parse --quiet --verify") {
        this.asked.push(command);
        return { exitCode: command[4] === "feature/x^{commit}" ? 1 : 0, stdout: "", stderr: "", durationMs: 0 };
      }
      return super.exec(ws, command);
    }
  }
  const s = pipelineWithCheck();
  s.symbols = { languages: ["kotlin"] };
  s.pipeline.steps[1] = { id: "validate", kind: "check", run: [["sh", "check.sh", "{base}"]], on: { done: "critique", failed: "implement" } };
  const adapter = new Remote([done(0.1), done(0.1)]);
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: based, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 12; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
  const lines = adapter.asked.map((a) => a.join(" "));
  assert.ok(lines.includes("git merge-base HEAD origin/feature/x"));
  assert.ok(lines.includes("git diff --unified=0 --merge-base origin/feature/x -- *.kt"));
  assert.equal(lines.some((l) => l.startsWith("git ") && / feature\/x( |$)/.test(l) && !l.includes("--verify")), false);
  const event = ledger.events.map((e) => e.event).find((e) => e.kind === "symbols-touched");
  assert.ok(event && event.kind === "symbols-touched" && event.base === "feature/x");
});

test("a judging role is told the commit the node's branch left its base at, not only the base's name", async () => {
  // Role contracts diff against this fact. A feature-branch base by name also holds commits the node did not make.
  class Pinned extends ScriptedAdapter {
    override async exec(_ws: WorkspaceRef, command: string[]) {
      const out = command.slice(0, 3).join(" ") === "git merge-base HEAD" ? `${"a".repeat(40)}\n` : "";
      return { exitCode: 0, stdout: out, stderr: "", durationMs: 0 };
    }
  }
  const adapter = new Pinned([done(0.1), done(0.1)]);
  const s = pipelineWithCheck();
  const critiqueStep = s.pipeline.steps[2];
  if (critiqueStep?.kind === "agent") critiqueStep.readOnly = true;
  const { summary } = await run(s, adapter, 12);
  assert.deepEqual(summary.done, ["n1"]);
  const critique = adapter.requests.find((r) => r.role === "critic");
  assert.equal(critique?.context.facts["baseRevision"], "a".repeat(40));
  // The one that writes the change is not asked: nothing is run in its workspace before it starts.
  assert.equal(adapter.requests.find((r) => r.role === "implementer")?.context.facts["baseRevision"], undefined);
});

test("symbols: nothing is asked or recorded without the setting; over the limit the rest are counted; a failure does not stop the node", async () => {
  const plain = new KotlinAdapter([done(0.1)]);
  const off = spec(undefined);
  off.pipeline.guards = { maxRounds: 5, maxHops: 20, noProgress: "off" };
  const r1 = await run(off, plain);
  assert.equal(r1.ledger.events.some((e) => e.event.kind === "symbols-touched"), false);
  assert.equal(plain.asked.length, 0);

  const capped = spec(undefined);
  capped.pipeline.guards = off.pipeline.guards;
  capped.symbols = { languages: ["kotlin"], max: 1 };
  const wide = new KotlinAdapter([done(0.1)]);
  const exec = wide.exec.bind(wide);
  wide.exec = async (ws, command) => command[1] === "diff" ? { exitCode: 0, stdout: "+++ b/src/Door.kt\n@@ -0,0 +1,9 @@\n", stderr: "", durationMs: 0 } : exec(ws, command);
  const r2 = await run(capped, wide);
  const event = r2.ledger.events.map((e) => e.event).find((e) => e.kind === "symbols-touched");
  assert.ok(event && event.kind === "symbols-touched");
  assert.equal(event.symbols.length, 1);
  assert.equal(event.omitted, 2);
  assert.equal(event.commit, undefined, "no commit was named by the adapter");
  assert.equal(event.symbols[0]!.ref.id, "shed/Door#");

  const broken = new KotlinAdapter([done(0.1)]);
  broken.exec = async () => { throw new Error("the sandbox is gone"); };
  const on = spec(undefined);
  on.pipeline.guards = off.pipeline.guards;
  on.symbols = { languages: ["kotlin"] };
  assert.deepEqual((await run(on, broken)).summary.done, ["n1"]);
});

// ----- guarantees -----

const reviewSpec = (accept?: EngagementSpec["roles"][string]["accept"]): EngagementSpec => {
  const s = spec({ perTask: { timeoutMs: 60_000 } });
  s.roles["reviewer"] = { adapter: "fake", ...(accept ? { accept } : {}) };
  s.pipeline.steps.push({ id: "review", kind: "agent", role: "reviewer", contractRef: "roles/reviewer.md", produces: ["findings"], readOnly: true, on: { done: "node-done" } });
  return s;
};

test("guarantees: a spec that needs read-only from an adapter that declares none is refused before any dispatch", () => {
  const adapter = new ScriptedAdapter([done(0.1)]);
  adapter.guarantees = { ...HARNESS, readOnly: "none" };
  assert.throws(
    () => new Controller(reviewSpec(), { provider, adapters: { fake: adapter }, observers: {}, ledger: new MemLedger(), log: () => {} }),
    /refused before any dispatch, 1 guarantee\(s\)[\s\S]*roles\.reviewer\.adapter[\s\S]*does not enforce read-only/,
  );
  assert.equal(adapter.requests.length, 0);
});

test("guarantees: a sweep is logged as a warning unless the role accepts it", () => {
  const adapter = new ScriptedAdapter([]);
  adapter.guarantees = { ...HARNESS, readOnly: "sweep", deadline: "none" };
  const logs: string[] = [];
  new Controller(reviewSpec(), { provider, adapters: { fake: adapter }, observers: {}, ledger: new MemLedger(), log: (l) => logs.push(l) });
  assert.deepEqual(logs.map((l) => l.match(/needs (\w+) from role (\w+)/)?.slice(1).join("/")).sort(), ["deadline/implementer", "deadline/reviewer", "readOnly/reviewer"]);
  const quiet: string[] = [];
  const s = reviewSpec({ readOnly: "sweep", deadline: "sweep" });
  s.roles["implementer"] = { adapter: "fake", accept: { deadline: "sweep" } };
  new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger: new MemLedger(), log: (l) => quiet.push(l) });
  assert.deepEqual(quiet, []);
});

/** Tasks report `running` until released; then the scripted result. */
class HangingAdapter extends ScriptedAdapter {
  hung = new Set<string>();
  cancelled: string[] = [];
  async createTask(request: TaskRequest): Promise<TaskRef> {
    const ref = await super.createTask(request);
    this.hung.add(ref.id);
    return ref;
  }
  async status(ref: TaskRef): Promise<TaskStatus> {
    return this.hung.has(ref.id) ? { state: "running" } : super.status(ref);
  }
  async cancel(ref: TaskRef) {
    this.cancelled.push(ref.id);
    this.hung.delete(ref.id);
  }
}

test("deadline sweep, cancel false: an overdue task fails with timeout, is abandoned, and its late result is collected and ignored", async () => {
  const adapter = new HangingAdapter([done(0.3), done(0.2)]);
  adapter.guarantees = { ...HARNESS, deadline: "sweep", cancel: false };
  const s = spec({ perTask: { timeoutMs: 30 } });
  s.roles["implementer"] = { adapter: "fake", accept: { deadline: "sweep" } };
  const ledger = new MemLedger();
  const logs: string[] = [];
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: (l) => logs.push(l) });
  await c.plan();
  for (let i = 0; i < 3 && adapter.requests.length === 0; i++) await c.tick();
  assert.equal(adapter.requests.length, 1);
  assert.ok(ledger.nodes.get("n1")?.taskDeadlines?.["1"], "the controller keeps the deadline");
  await c.tick();
  assert.equal(ledger.nodes.get("n1")?.round, 0, "not overdue yet: still running");

  await new Promise((r) => setTimeout(r, 50));
  await c.tick(); // overdue: failed with timeout, routed back to implement
  const exited = ledger.events.map((e) => e.event).filter((e) => e.kind === "exited");
  assert.deepEqual(exited.map((e) => e.kind === "exited" && e.exit), ["failed"]);
  const st = ledger.nodes.get("n1")!;
  assert.match(st.refs["lastCheckFailure"] ?? "", /timeout: still running after 30ms; abandoned by the controller/);
  assert.deepEqual(st.abandoned?.map((a) => [a.ref.id, a.reason, a.stepId]), [["1", "timeout", "implement"]]);
  assert.equal(st.taskDeadlines, undefined);
  assert.deepEqual(adapter.cancelled, [], "cancel is never called on an adapter that cannot cancel");
  assert.ok(logs.some((l) => /could not stop task 1 \(implement\): fake cannot stop a task/.test(l)));
  assert.ok(ledger.kinds().includes("abandoned"));

  // The retry runs; the abandoned task then finishes with a `done` that must not route anything.
  for (let i = 0; i < 3 && adapter.requests.length < 2; i++) await c.tick();
  assert.equal(adapter.requests.length, 2);
  adapter.hung.delete("1");
  await c.tick();
  const late = ledger.events.map((e) => e.event).filter((e) => e.kind === "abandoned-exited");
  assert.deepEqual(late.map((e) => e.kind === "abandoned-exited" && [e.task.id, e.exit]), [["1", "done"]]);
  assert.equal(ledger.nodes.get("n1")?.abandoned, undefined);
  assert.equal(ledger.nodes.get("n1")?.terminal, undefined, "the late `done` did not finish the node");
  assert.equal(ledger.nodes.get("n1")?.spend.usd, 0.3, "what the abandoned task spent still counts");

  adapter.hung.delete("2");
  for (let i = 0; i < 3; i++) await c.tick();
  assert.equal(ledger.nodes.get("n1")?.terminal, "done");
  assert.equal(ledger.events.filter((e) => e.event.kind === "exited").length, 2, "only the retry's exit was routed");
});

test("deadline sweep, cancel true: the overdue task is cancelled, not abandoned", async () => {
  const adapter = new HangingAdapter([done(0.1), done(0.1)]);
  adapter.guarantees = { ...HARNESS, deadline: "none", cancel: true };
  const s = spec({ perTask: { timeoutMs: 20 } });
  const ledger = new MemLedger();
  const c = new Controller(s, { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 3 && adapter.requests.length === 0; i++) await c.tick();
  await new Promise((r) => setTimeout(r, 40));
  await c.tick();
  assert.deepEqual(adapter.cancelled, ["1"]);
  assert.equal(ledger.nodes.get("n1")?.abandoned, undefined);
  assert.match(ledger.nodes.get("n1")?.refs["lastCheckFailure"] ?? "", /timeout: still running after 20ms; cancelled by the controller/);
});

test("a harness deadline is the adapter's: the controller keeps none of its own", async () => {
  const adapter = new HangingAdapter([done(0.1)]);
  const ledger = new MemLedger();
  const c = new Controller(spec({ perTask: { timeoutMs: 1 } }), { provider, adapters: { fake: adapter }, observers: {}, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 3 && adapter.requests.length === 0; i++) await c.tick();
  await new Promise((r) => setTimeout(r, 10));
  await c.tick();
  assert.equal(ledger.nodes.get("n1")?.taskDeadlines, undefined);
  assert.equal(ledger.kinds().includes("exited"), false, "still running: the adapter kills at its deadline, not the controller");
});

test("checks run on the adapter the pipeline's agent steps use, not on whichever adapter was registered first", async () => {
  /** An adapter with its own id, that keeps what it was asked to provision and run. */
  class Named extends ScriptedAdapter {
    execs: string[][] = [];
    provisioned: string[] = [];
    constructor(private readonly name: string, script: TaskResult[]) {
      super(script);
    }
    override info() {
      return { ...super.info(), id: this.name };
    }
    override async provisionWorkspace(nodeKey: string): Promise<WorkspaceRef> {
      this.provisioned.push(nodeKey);
      return { id: nodeKey, kind: "worktree", location: `/${this.name}/${nodeKey}` };
    }
    override async createTask(request: TaskRequest): Promise<TaskRef> {
      return { ...(await super.createTask(request)), adapterId: this.name };
    }
    override async exec(ws: WorkspaceRef, command: string[]) {
      this.execs.push([ws.location, ...command]);
      return super.exec(ws, command);
    }
  }
  const run = async (roles: EngagementSpec["roles"], adapters: Record<string, Named>) => {
    const s = spec(undefined);
    s.roles = roles;
    s.pipeline.steps = [
      { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "validate", failed: "escalate" } },
      { id: "validate", kind: "check", run: [["true"]], on: { done: "node-done", failed: "escalate" } },
    ];
    const c = new Controller(s, { provider, adapters, observers: {}, ledger: new MemLedger(), log: () => {} });
    await c.plan();
    for (let i = 0; i < 12; i++) {
      await c.tick();
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.deepEqual((await c.summary()).done, ["n1"]);
  };

  // A spare role, declared first and used by no step, registers its adapter first. The work is on `main`.
  const spare = new Named("spare", []);
  const main = new Named("main", [done(0.1)]);
  await run({ spare: { adapter: "spare" }, implementer: { adapter: "main" } }, { spare, main });
  assert.deepEqual(main.execs, [["/main/n1", "true"]], "the check ran where the implementer worked");
  assert.deepEqual(spare.execs, []);
  assert.deepEqual(spare.provisioned, [], "and the unused adapter was never asked for a workspace");

  // One adapter: as before.
  const only = new Named("only", [done(0.1)]);
  await run({ implementer: { adapter: "only" } }, { only });
  assert.deepEqual(only.execs, [["/only/n1", "true"]]);
});

test("failedOn: a failed check sends the node back with nobody acting, tells the agent where to look, and does not send it back twice", async () => {
  const withBranch: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", title: "Node one", dependsOn: [], meta: { branch: "work/n1" } }], derivedFrom: { id: "fake", version: "0" } }) };
  const adapter = new ScriptedAdapter([done(0.1), done(0.1)]) as ScriptedAdapter & { openPullRequest: NonNullable<Adapter["openPullRequest"]> };
  adapter.openPullRequest = async () => "https://github.com/acme/widgets/pull/7";
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "merge", failed: "escalate" } },
    { id: "merge", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "pr-merged", candidateRef: "pr", verdicts: ["merged"], failedOn: { checks: ["test"] } }, on: { done: "node-done", failed: "implement" } },
  ];
  const facts: LedgerEventRecord[] = [];
  let n = 0;
  const ran = (passed: boolean, head: string) => {
    n += 1;
    const at = new Date().toISOString();
    facts.push({ at, event: { kind: "fact-observed", subject: { kind: "commit", id: `github/acme/widgets/commit/${head}` }, fact: passed ? "checks-passed" : "checks-failed", source: { ref: { kind: "source", id: `github/delivery/d${n}` }, system: "github", uri: `https://github.com/acme/widgets/runs/${n}`, sha256: "0".repeat(64), retrievedAt: at }, attributes: { headSha: head, report: "check-run", checkSha256: checkId("test"), runId: String(n) } } });
  };
  const ledger = new MemLedger();
  const observer = new PrMergedObserver({ facts: async () => facts });
  const c = new Controller(s, { provider: withBranch, adapters: { fake: adapter }, observers: { "pr-merged": observer }, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 4; i++) await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"], "no fact yet: it waits");

  ran(false, "a".repeat(40));
  for (let i = 0; i < 2; i++) await c.tick();
  const refusals = () => ledger.events.map((e) => e.event).filter((e) => e.kind === "gate-rejected");
  assert.equal(refusals().length, 1);
  const refusal = refusals()[0]!;
  assert.equal(refusal.kind === "gate-rejected" && refusal.summary, "https://github.com/acme/widgets/pull/7: test failed on aaaaaaaaaaaa");
  assert.match(refusal.kind === "gate-rejected" ? (refusal.by?.id ?? "") : "", /^controller\//, "the ledger says the controller refused it, not a person");
  assert.deepEqual(refusal.kind === "gate-rejected" && refusal.evidence?.map((a) => a.ref), ["https://github.com/acme/widgets/runs/1"]);
  assert.equal(adapter.requests.length, 2, "the gate's failed route: the work is redone");
  assert.match(adapter.requests[1]!.context.facts["lastValidateFailure"] ?? "", /The check `test` failed on commit aaaaaaaaaaaa[\s\S]*Read it yourself/);

  for (let i = 0; i < 4; i++) await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"], "parked again");
  assert.equal(refusals().length, 1, "the same failure does not send it back a second time");

  ran(true, "b".repeat(40));
  facts.push({ at: new Date().toISOString(), event: { kind: "fact-observed", subject: { kind: "pullRequest", id: "github/acme/widgets/pull/7" }, fact: "merged", source: { ref: { kind: "source", id: "github/delivery/m" }, system: "github", uri: "https://github.com/acme/widgets/pull/7", sha256: "0".repeat(64), retrievedAt: "" }, attributes: {} } });
  for (let i = 0; i < 2; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);

  const card = scorecard({ events: ledger.events, states: [...ledger.nodes.values()], nodes: [{ key: "n1" }] });
  assert.deepEqual(card.nodes[0]!.touches, { gates: 1, rulings: 0, reopens: 0, rejects: 0, overrules: 0 }, "a person merged, and did nothing else");
  assert.equal(card.nodes[0]!.sentBack, 1);
});

test("failedOn: more standing failures than a node keeps track of send it back once, and not again with nothing new", async () => {
  const withBranch: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", title: "Node one", dependsOn: [], meta: { branch: "work/n1" } }], derivedFrom: { id: "fake", version: "0" } }) };
  const adapter = new ScriptedAdapter([done(0.1), done(0.1), done(0.1)]) as ScriptedAdapter & { openPullRequest: NonNullable<Adapter["openPullRequest"]> };
  adapter.openPullRequest = async () => "https://github.com/acme/widgets/pull/7";
  const s = spec(undefined);
  s.pipeline.steps = [
    { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "merge", failed: "escalate" } },
    { id: "merge", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "pr-merged", candidateRef: "pr", verdicts: ["merged"], failedOn: { statuses: "all" } }, on: { done: "node-done", failed: "implement" } },
  ];
  // Anyone who can write to the repository can set a status under any context: 201 of them, each failed, on the head commit.
  const head = "a".repeat(40);
  const at = new Date().toISOString();
  const facts: LedgerEventRecord[] = Array.from({ length: 201 }, (_, i) => ({
    at,
    event: { kind: "fact-observed", subject: { kind: "commit", id: `github/acme/widgets/commit/${head}` }, fact: "checks-failed", source: { ref: { kind: "source", id: `github/delivery/s${i}` }, system: "github", uri: `https://github.com/acme/widgets/commit/${head}`, sha256: "0".repeat(64), retrievedAt: at }, attributes: { headSha: head, report: "status", checkSha256: statusId(`junk/${i}`), statusId: String(i) } },
  }));
  const ledger = new MemLedger();
  const c = new Controller(s, { provider: withBranch, adapters: { fake: adapter }, observers: { "pr-merged": new PrMergedObserver({ facts: async () => facts }) }, ledger, log: () => {} });
  await c.plan();
  for (let i = 0; i < 6; i++) await c.tick();
  const refusals = () => ledger.events.map((e) => e.event).filter((e) => e.kind === "gate-rejected");
  assert.equal(refusals().length, 1);
  const refusal = refusals()[0]!;
  assert.equal(refusal.kind === "gate-rejected" && refusal.summary, "https://github.com/acme/widgets/pull/7: 200 commit statuses failed on aaaaaaaaaaaa; 1 more not acted on");
  for (let i = 0; i < 8; i++) await c.tick();
  assert.deepEqual((await c.summary()).parked, ["n1"], "parked again, with nothing new");
  assert.equal(refusals().length, 1, "no report sends the node back a second time, and the one there was no room for sends it back never");
  assert.equal(adapter.requests.length, 2);
  // The forge no longer refuses this node; a merge still clears its gate.
  facts.push({ at: new Date().toISOString(), event: { kind: "fact-observed", subject: { kind: "pullRequest", id: "github/acme/widgets/pull/7" }, fact: "merged", source: { ref: { kind: "source", id: "github/delivery/m" }, system: "github", uri: "https://github.com/acme/widgets/pull/7", sha256: "0".repeat(64), retrievedAt: "" }, attributes: {} } });
  for (let i = 0; i < 2; i++) await c.tick();
  assert.deepEqual((await c.summary()).done, ["n1"]);
});

test("failedOn: a gate whose spec does not set it stays parked whatever the forge reported, and a refusal with no route stops for a person", async () => {
  const build = (failedOn: boolean, onFailed?: string) => {
    const s = spec(undefined);
    s.pipeline.steps = [
      { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "merge", failed: "escalate" } },
      { id: "merge", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "pr-merged", candidateRef: "branch", verdicts: ["merged"], ...(failedOn ? { failedOn: { reviews: "changes-requested" as const } } : {}) }, on: { done: "node-done", ...(onFailed ? { failed: onFailed } : {}) } },
    ];
    return s;
  };
  const withBranch: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: { branch: "work/n1" } }], derivedFrom: { id: "fake", version: "0" } }) };
  const asked: LedgerEventRecord[] = [{ at: "2999-01-01T00:00:00.000Z", event: { kind: "fact-observed", subject: { kind: "pullRequest", id: "github/acme/widgets/pull/7" }, fact: "changes-requested", source: { ref: { kind: "source", id: "github/delivery/r1" }, system: "github", uri: "https://github.com/acme/widgets/pull/7#pullrequestreview-1", sha256: "0".repeat(64), retrievedAt: "" }, attributes: { reviewer: "ann", reviewId: "1", headSha: "a".repeat(40) } } }];
  const go = async (s: EngagementSpec) => {
    const ledger = new MemLedger();
    const c = new Controller(s, { provider: withBranch, adapters: { fake: new ScriptedAdapter([done(0.1)]) }, observers: { "pr-merged": new PrMergedObserver({ facts: async () => asked }, { repo: "acme/widgets" }) }, ledger, log: () => {} });
    await c.plan();
    for (let i = 0; i < 5; i++) await c.tick();
    return { ledger, summary: await c.summary() };
  };
  const plain = await go(build(false, "implement"));
  assert.deepEqual(plain.summary.parked, ["n1"]);
  assert.ok(!plain.ledger.kinds().includes("gate-rejected"), "an existing spec behaves as it did");
  const stops = await go(build(true));
  assert.deepEqual(stops.summary.escalated, ["n1"], "no `failed` route on the gate: a person looks");
  assert.ok(stops.ledger.kinds().includes("gate-rejected"));
});

test("failedOn: a run stays up while a node is parked at a gate the forge can refuse, and returns as before when no gate is", async () => {
  const withBranch: Provider<unknown> = { ...provider, deriveGraph: async () => ({ nodes: [{ key: "n1", dependsOn: [], meta: { branch: "work/n1" } }], derivedFrom: { id: "fake", version: "0" } }) };
  const build = (failedOn: boolean) => {
    const s = spec(undefined);
    s.pipeline.steps = [
      { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "merge", failed: "escalate" } },
      { id: "merge", kind: "human", gate: { summary: "merge it" }, acceptance: { observer: "pr-merged", candidateRef: "branch", verdicts: ["merged"], ...(failedOn ? { failedOn: { checks: "all" as const } } : {}) }, on: { done: "node-done", failed: "implement" } },
    ];
    return s;
  };
  const at = "2999-01-01T00:00:00.000Z";
  const fact = (what: string, id: string): LedgerEventRecord => ({ at, event: { kind: "fact-observed", subject: { kind: "commit", id: "c" }, fact: what, source: { ref: { kind: "source", id }, system: "github", uri: "https://github.com/acme/widgets/runs/1", sha256: "0".repeat(64), retrievedAt: at }, attributes: { headSha: "a".repeat(40), report: "check-run", runId: id } } });
  // The forge says nothing for a while, then a check fails, and later the pull request is merged.
  const forge = () => {
    let asked = 0;
    return { asked: () => asked, facts: async () => ((asked += 1), asked < 6 ? [] : asked < 14 ? [fact("checks-failed", "d1")] : [fact("checks-failed", "d1"), fact("merged", "d2")]) };
  };

  const quiet = forge();
  const plain = new Controller(build(false), { provider: withBranch, adapters: { fake: new ScriptedAdapter([done(0.1)]) }, observers: { "pr-merged": new PrMergedObserver(quiet, { repo: "acme/widgets" }) }, ledger: new MemLedger(), log: () => {} });
  await plain.plan();
  assert.deepEqual((await plain.runUntilSettled({ pollMs: 1, maxTicks: 60 })).parked, ["n1"], "no failedOn: the run ends with the node parked, as it always did");
  assert.ok(quiet.asked() < 6, "and it did not wait for the forge");

  const lines: string[] = [];
  const ledger = new MemLedger();
  const adapter = new ScriptedAdapter([done(0.1), done(0.1)]);
  const c = new Controller(build(true), { provider: withBranch, adapters: { fake: adapter }, observers: { "pr-merged": new PrMergedObserver(forge(), { repo: "acme/widgets" }) }, ledger, log: (l) => lines.push(l) });
  await c.plan();
  const end = await c.runUntilSettled({ pollMs: 1, maxTicks: 200 });
  assert.deepEqual(end.done, ["n1"], "it waited, was sent back by the failed check, parked again, and saw the merge");
  assert.equal(adapter.requests.length, 2);
  assert.deepEqual(ledger.kinds().filter((k) => k.startsWith("gate-")), ["gate-parked", "gate-rejected", "gate-parked", "gate-cleared"]);
  assert.equal(lines.filter((l) => l.startsWith("waiting: n1 is parked at a gate the forge can refuse")).length, 1, "said once, not at every poll");
});
