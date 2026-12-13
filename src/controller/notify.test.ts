/**
 * Notices: what the webhook is sent, in both formats; that a webhook's failure
 * is an error with no URL in it; and that the controller tells a person once
 * for each stop, after the ledger has it, and is never held up by a notifier.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { Adapter, AdapterGuarantees, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import type { Provider } from "../contracts/provider.js";
import { Controller } from "./controller.js";
import { noticeText, webhookNotifier } from "./notify.js";
import type { Notice, Notifier } from "./notify.js";
import type { EngagementSpec } from "./spec.js";

const NOTICE: Notice = {
  kind: "gate-parked",
  engagement: "checkout-2026-12",
  node: "my-account",
  step: "merge",
  reason: "merge the pull request",
  pullRequest: "https://github.com/acme/shed/pull/7",
  evidence: "/work/.percheron/evidence/my-account",
  at: "2026-12-13T00:00:00.000Z",
};

/** A webhook that answers `status` and remembers what it was sent. */
async function receiver(status = 200, delayMs = 0) {
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push({ type: req.headers["content-type"], body: JSON.parse(raw) });
      setTimeout(() => { res.statusCode = status; res.end(); }, delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/s3cret-path`;
  return { url, bodies, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

test("notice text: the stop, the reason, then what a person needs to act on it", () => {
  assert.equal(
    noticeText(NOTICE),
    "percheron: checkout-2026-12/my-account is waiting at a gate (merge)\nmerge the pull request\nhttps://github.com/acme/shed/pull/7\nevidence: /work/.percheron/evidence/my-account",
  );
  assert.equal(
    noticeText({ kind: "escalated", engagement: "e", node: "n", reason: "guard maxRounds exceeded", next: "Fix the cause, then `percheron retry`.", at: NOTICE.at }),
    "percheron: e/n escalated\nguard maxRounds exceeded\nFix the cause, then `percheron retry`.",
  );
});

test("webhook: json posts the notice's fields with its text; slack posts the body a Slack webhook takes", async () => {
  const hook = await receiver();
  try {
    const env = { HOOK: hook.url };
    await webhookNotifier({ urlEnv: "HOOK", env }).notify(NOTICE);
    await webhookNotifier({ urlEnv: "HOOK", format: "slack", env }).notify(NOTICE);
    assert.deepEqual(hook.bodies, [
      { type: "application/json", body: { ...NOTICE, text: noticeText(NOTICE) } },
      { type: "application/json", body: { text: noticeText(NOTICE) } },
    ]);
  } finally {
    await hook.close();
  }
});

test("webhook: an unset variable, a refusal, a dead address and a slow answer are errors, and none of them repeats the URL", async () => {
  await assert.rejects(webhookNotifier({ urlEnv: "HOOK", env: {} }).notify(NOTICE), /^Error: HOOK is not set$/);

  const refusing = await receiver(403);
  const slow = await receiver(200, 500);
  try {
    const failures: string[] = [];
    const attempt = async (url: string, timeoutMs?: number) => {
      try {
        await webhookNotifier({ urlEnv: "HOOK", env: { HOOK: url }, ...(timeoutMs ? { timeoutMs } : {}) }).notify(NOTICE);
        failures.push("sent");
      } catch (err) {
        failures.push((err as Error).message);
      }
    };
    await attempt(refusing.url);
    await attempt("http://127.0.0.1:1/hook/s3cret-path");
    await attempt(slow.url, 50);
    assert.deepEqual(failures, ["the webhook answered 403", "the webhook could not be reached", "the webhook did not answer in time"]);
    assert.ok(!failures.join(" ").includes("s3cret"), "a webhook URL is a secret");
  } finally {
    await refusing.close();
    await slow.close();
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

const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };

class ScriptedAdapter implements Adapter {
  requests: TaskRequest[] = [];
  constructor(private readonly results: TaskResult[]) {}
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
    const result = this.results[Number(ref.id) - 1];
    if (!result) throw new Error("unscripted task");
    return { state: "exited", result };
  }
  async cancel() {}
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  }
}

const provider: Provider<unknown> = {
  info: () => ({ id: "fake", version: "0", requires: [] }),
  parseConfig: (raw) => raw,
  preflight: async () => [],
  deriveGraph: async () => ({ nodes: [{ key: "n1", title: "Node one", dependsOn: [], meta: {} }], derivedFrom: { id: "fake", version: "0" } }),
  readiness: async () => ({ ready: true, blockedBy: [] }),
  nodeContext: async (_c, node) => ({ key: node.key, briefRefs: [], facts: {} }),
  onTransition: async () => {},
};

const done: TaskResult = { exit: "done", artifacts: [{ kind: "report", ref: "/dev/null" }], spend: { usd: 0.1 } };
const blocked: TaskResult = { exit: "blocked", artifacts: [], spend: { usd: 0.1 } };

/** implement, then a sign-off gate. `blocked` from the implementer escalates. */
function spec(): EngagementSpec {
  return {
    name: "t",
    work: { provider: "fake", config: {} },
    roles: { implementer: { adapter: "fake" } },
    pipeline: {
      entry: "implement",
      guards: { maxRounds: 5, maxHops: 20 },
      steps: [
        { id: "implement", kind: "agent", role: "implementer", contractRef: "r.md", produces: ["report"], on: { done: "sign", failed: "escalate", blocked: "escalate" } },
        { id: "sign", kind: "human", gate: { summary: "ratify the slice" }, acceptance: { observer: "sign-off", candidateRef: "", verdicts: ["signed"] }, on: { done: "node-done", failed: "escalate" } },
      ],
    },
  };
}

async function drive(results: TaskResult[], notify: { notifier: Notifier; on?: readonly Notice["kind"][]; evidenceRoot?: string }, ticks = 8) {
  const ledger = new MemLedger();
  const lines: string[] = [];
  const c = new Controller(spec(), { provider, adapters: { fake: new ScriptedAdapter(results) }, observers: {}, ledger, notify, log: (l) => lines.push(l) });
  await c.plan();
  for (let i = 0; i < ticks; i++) await c.tick();
  return { ledger, lines, summary: await c.summary(), controller: c };
}

test("a node that parks at a gate is told of once, however many ticks it waits, with what clears it", async () => {
  const sent: Notice[] = [];
  const kindsWhenSent: string[][] = [];
  let ledgerRef: MemLedger | undefined;
  const notifier: Notifier = { notify: async (n) => { sent.push(n); kindsWhenSent.push((ledgerRef?.events ?? []).map((e) => e.event.kind)); } };
  const ledger = new MemLedger();
  ledgerRef = ledger;
  const c = new Controller(spec(), { provider, adapters: { fake: new ScriptedAdapter([done]) }, observers: {}, ledger, notify: { notifier, evidenceRoot: "/work/.percheron/evidence/" }, log: () => {} });
  await c.plan();
  for (let i = 0; i < 8; i++) await c.tick();

  assert.deepEqual((await c.summary()).parked, ["n1"]);
  assert.equal(sent.length, 1);
  const { at, ...rest } = sent[0]!;
  assert.ok(!Number.isNaN(Date.parse(at)));
  assert.deepEqual(rest, {
    kind: "gate-parked",
    engagement: "t",
    node: "n1",
    title: "Node one",
    step: "sign",
    reason: "ratify the slice",
    next: "Clear it with `percheron accept`, or send it back with `percheron reject`.",
    evidence: "/work/.percheron/evidence/n1",
  });
  assert.ok(kindsWhenSent[0]!.includes("gate-parked"), "the ledger has the stop before anyone is told of it");
});

test("an escalation is told of with its step and its reason; `on` leaves out the stops nobody asked about", async () => {
  const sent: Notice[] = [];
  const notifier: Notifier = { notify: async (n) => { sent.push(n); } };

  const escalated = await drive([blocked], { notifier });
  assert.deepEqual(escalated.summary.escalated, ["n1"]);
  assert.deepEqual(sent.map((n) => [n.kind, n.node, n.step]), [["escalated", "n1", "implement"]]);
  const summary = escalated.ledger.events.map((e) => e.event).find((e) => e.kind === "escalated");
  assert.equal(sent[0]!.reason, summary && summary.kind === "escalated" ? summary.summary : "");
  assert.equal(sent[0]!.evidence, undefined, "no evidence root, no path");

  sent.length = 0;
  await drive([done], { notifier, on: ["escalated"] });
  assert.deepEqual(sent, [], "parked, and only escalations were asked for");
  await drive([blocked], { notifier, on: ["gate-parked"] });
  assert.deepEqual(sent, []);
});

test("a notifier that fails is one log line; the node is parked on the ledger all the same", async () => {
  const failing: Notifier = { notify: async () => { throw new Error("the webhook answered 500"); } };
  const { ledger, lines, summary } = await drive([done], { notifier: failing });
  assert.deepEqual(summary.parked, ["n1"]);
  assert.ok(ledger.events.some((e) => e.event.kind === "gate-parked"));
  assert.deepEqual(lines.filter((l) => l.includes("notice")), ["n1: could not send the gate-parked notice: the webhook answered 500"]);
});
