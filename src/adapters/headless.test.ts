/** headlessArgs: what a task is allowed to do. */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { TaskRequest } from "../contracts/adapter.js";
import { headlessArgs, parseHeadlessResult } from "./headless.js";

const request = (readOnly: boolean): TaskRequest => ({
  idempotencyKey: "k", role: "reviewer", contractRef: "r.md", produces: ["findings"],
  context: { key: "n1", briefRefs: [], facts: {} }, workspace: { id: "n1", kind: "worktree", location: "/ws" },
  ...(readOnly ? { readOnly: true } : {}),
});
const allowed = (args: string[]) => args[args.indexOf("--allowedTools") + 1];

test("a read-only task may write under its artifacts directory and nowhere else", () => {
  const args = headlessArgs(request(true), { prompt: "p", tools: ["Read", "Grep", "Glob"], artifactsDir: "/percheron/evidence/reviewer-1/" });
  assert.equal(allowed(args), "Read,Grep,Glob,Edit(//percheron/evidence/reviewer-1/**)");
  assert.ok(!args.includes("acceptEdits"), "no blanket edit permission");
});

test("a writing task keeps its tool list as given", () => {
  const args = headlessArgs(request(false), { prompt: "p", tools: ["Read", "Write"], artifactsDir: "/a" });
  assert.equal(allowed(args), "Read,Write");
  assert.ok(args.includes("acceptEdits"));
});

test("the result says how many turns the run took when the harness says so, and nothing when it does not", () => {
  const result = (extra: Record<string, unknown>) => parseHeadlessResult(JSON.stringify({ result: 'done {"exit":"done"}', ...extra }));
  assert.deepEqual(result({ num_turns: 14, total_cost_usd: 0.31, duration_ms: 42_000 }), { exit: "done", spend: { usd: 0.31, wallClockMs: 42_000 }, turns: 14 });
  const silent = result({});
  assert.deepEqual(silent?.spend, {});
  assert.ok(silent && !("turns" in silent));
});
