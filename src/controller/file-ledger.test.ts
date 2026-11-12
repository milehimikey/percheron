/** FileLedger: conditional writes, positions, and files from before they existed. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodePipelineState } from "../contracts/ledger.js";
import { FileLedger } from "./file-ledger.js";

const state = (nodeKey: string, hops = 0): NodePipelineState => ({ nodeKey, stepId: null, round: 0, hops, spend: {}, refs: {} });
const path = async () => join(await mkdtemp(join(tmpdir(), "percheron-ledger-")), "ledger.json");

test("a write conditioned on a position that is still current succeeds", async () => {
  const ledger = new FileLedger(await path());
  const { position } = await ledger.load();
  const res = await ledger.append({ kind: "escalated", nodeKey: "a", summary: "x" }, { nodeKey: "a", after: position });
  assert.equal(res.ok, true);
  assert.equal((await ledger.load()).events.length, 1);
});

test("a write is refused when the node was written after the position read", async () => {
  const ledger = new FileLedger(await path());
  const { position } = await ledger.load();
  await ledger.setNodeState(state("a", 1)); // another writer got there first
  const res = await ledger.setNodeState(state("a", 9), { nodeKey: "a", after: position });
  assert.deepEqual({ ok: res.ok, conflict: "conflict" in res && res.conflict }, { ok: false, conflict: true });
  const { nodes } = await ledger.load();
  assert.equal(nodes[0]?.hops, 1, "the refused write changed nothing");
});

test("a write about one node does not conflict with a condition on another", async () => {
  const ledger = new FileLedger(await path());
  const { position } = await ledger.load();
  await ledger.append({ kind: "escalated", nodeKey: "b", summary: "x" });
  const res = await ledger.append({ kind: "escalated", nodeKey: "a", summary: "y" }, { nodeKey: "a", after: position });
  assert.equal(res.ok, true);
});

test("the position a write returns lets the same writer continue", async () => {
  const ledger = new FileLedger(await path());
  const first = await ledger.append({ kind: "escalated", nodeKey: "a", summary: "1" });
  const second = await ledger.append({ kind: "reopened", nodeKey: "a", summary: "2" }, { nodeKey: "a", after: first.position });
  assert.equal(second.ok, true);
});

test("an unconditioned writer is never refused, and writes fired together all land", async () => {
  const ledger = new FileLedger(await path());
  await Promise.all(Array.from({ length: 20 }, (_, i) => ledger.append({ kind: "escalated", nodeKey: `n${i}`, summary: "x" })));
  const { events, position } = await ledger.load();
  assert.equal(events.length, 20);
  assert.equal(position, "20");
});

test("a ledger file written before conditional writes existed still loads and accepts conditions", async () => {
  const p = await path();
  await writeFile(p, JSON.stringify({ ledgerVersion: 1, nodes: { a: state("a") }, events: [{ at: "2026-10-31T00:00:00Z", event: { kind: "escalated", nodeKey: "a", summary: "old" } }] }));
  const ledger = new FileLedger(p);
  const { position, events } = await ledger.load();
  assert.equal(events.length, 1);
  const res = await ledger.append({ kind: "reopened", nodeKey: "a", summary: "new" }, { nodeKey: "a", after: position });
  assert.equal(res.ok, true);
  assert.equal(JSON.parse(await readFile(p, "utf8")).seq, 2);
});
