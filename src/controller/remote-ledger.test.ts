/**
 * The ledger contract against a running ledger service. Skipped unless
 * PERCHERON_LEDGER_URL is set: it needs the service in `server/` and the Axon
 * Server behind it (`docker compose up -d` there, then `./gradlew bootRun`).
 *
 *   PERCHERON_LEDGER_URL=http://localhost:8090 npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { NodePipelineState } from "../contracts/ledger.js";
import { RemoteLedger } from "./remote-ledger.js";

const url = process.env["PERCHERON_LEDGER_URL"];
const state = (nodeKey: string, hops: number): NodePipelineState => ({ nodeKey, stepId: "work", round: 0, hops, spend: {}, refs: {} });

test("remote ledger: events and node state come back in order, per engagement", { skip: !url }, async () => {
  const name = `contract-${Date.now()}`;
  const ledger = new RemoteLedger(url!, name);
  assert.deepEqual((await ledger.load()).events, []);
  await ledger.append({ kind: "reopened", nodeKey: "a", summary: "one" });
  await ledger.setNodeState(state("a", 1));
  await ledger.append({ kind: "reopened", nodeKey: "b", summary: "two" });
  await ledger.setNodeState(state("a", 2));
  const got = await ledger.load();
  assert.deepEqual(got.events.map((e) => (e.event.kind === "reopened" ? e.event.summary : "")), ["one", "two"]);
  assert.deepEqual(got.nodes, [state("a", 2)], "the latest state of a node is the one that counts");
  assert.deepEqual((await new RemoteLedger(url!, `${name}-other`).load()).events, [], "another engagement sees none of it");
});

test("remote ledger: a conditional write is refused when the node moved, and only then", { skip: !url }, async () => {
  const ledger = new RemoteLedger(url!, `contract-cond-${Date.now()}`);
  await ledger.append({ kind: "reopened", nodeKey: "a", summary: "start" });
  const { position } = await ledger.load();
  const first = await ledger.append({ kind: "claimed", nodeKey: "a", by: "one", until: "2099-01-01T00:00:00Z" }, { nodeKey: "a", after: position });
  assert.equal(first.ok, true);
  const second = await ledger.append({ kind: "claimed", nodeKey: "a", by: "two", until: "2099-01-01T00:00:00Z" }, { nodeKey: "a", after: position });
  assert.deepEqual([second.ok, "conflict" in second && second.conflict], [false, true], "the same position is stale once someone wrote about the node");
  const other = await ledger.setNodeState(state("b", 1), { nodeKey: "b", after: position });
  assert.equal(other.ok, true, "a write about another node is not in the way");
  const racers = await Promise.all(["x", "y", "z"].map((by) => ledger.append({ kind: "claimed", nodeKey: "c", by, until: "2099-01-01T00:00:00Z" }, { nodeKey: "c", after: position })));
  assert.equal(racers.filter((r) => r.ok).length, 1, "of three writers racing for one node from the same position, the store lets one through");
});
