/** headlessArgs: what a task is allowed to do. */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { TaskRequest } from "../contracts/adapter.js";
import { headlessArgs } from "./headless.js";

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
