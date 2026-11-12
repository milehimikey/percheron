/** The review file round trip, and a review session applied as one batch. */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { DecisionRecord } from "../contracts/decision.js";
import { parseReviewFile, reviewTemplate } from "./review-file.js";

const rec = (id: string): DecisionRecord => ({
  ref: { kind: "decision", id, version: "1" },
  class: "naming",
  scope: { level: "node", ref: { kind: "node", id: "t/a" } },
  question: 'What form do "loan" ids take?',
  options: [{ id: "x", text: "X: with a colon" }, { id: "y", text: "Y" }],
  choice: "x",
  basis: [{ cite: "a.md:1" }],
  confidence: "low",
  reversibility: "cheap",
  claimedDependents: [],
  madeBy: { role: "implementer", run: { kind: "run", id: "r" } },
  decidedAt: "2026-11-11T00:00:00Z",
});
const queued = (id: string) => ({ record: rec(id), status: "in-force" as const, originNode: "a", originStep: "s", rulings: [], consumers: 2 });

test("an untouched template parses to nothing: every entry is skipped", () => {
  const text = reviewTemplate("t", [queued("t/a/one"), queued("t/a/two")]);
  assert.match(text, /# \* x: X: with a colon/);
  assert.deepEqual(parseReviewFile(text), { inputs: [], skipped: 2, problems: [] });
});

test("filled-in entries become rulings; empty ones are skipped", () => {
  const text = `
by: mk
rulings:
  - decision: "t/a/one"
    ruling: confirm
  - decision: "t/a/two"
    ruling: overrule
    own: "Sequential numbers"
    reason: "read aloud"
    classWide: true
  - decision: "t/a/three"
    ruling: except
    reason: "not for imports"
  - decision: "t/a/four"
    ruling: overrule
    choice: y
    reason: r
  - decision: "t/a/five"
    ruling:
`;
  const { inputs, skipped, problems } = parseReviewFile(text);
  assert.deepEqual(problems, []);
  assert.equal(skipped, 1);
  assert.deepEqual(inputs, [
    { decision: "t/a/one", outcome: "confirm", by: "mk" },
    { decision: "t/a/two", outcome: "overrule", replacementText: "Sequential numbers", reason: "read aloud", effect: "class-in-scope", by: "mk" },
    { decision: "t/a/three", outcome: "confirm-with-exception", reason: "not for imports", by: "mk" },
    { decision: "t/a/four", outcome: "overrule", replacementChoice: "y", reason: "r", by: "mk" },
  ]);
});

test("a malformed review file is refused whole, each problem named", () => {
  const { inputs, problems } = parseReviewFile(`
rulings:
  - decision: "t/a/one"
    ruling: maybe
  - ruling: confirm
  - decision: "t/a/two"
    ruling: confirm
    choice: y
  - decision: "t/a/three"
    ruling: confirm
    verdict: yes
`);
  assert.deepEqual(problems, [
    "t/a/one: ruling must be confirm, except or overrule",
    "rulings[1]: missing `decision`",
    "t/a/two: `choice` and `own` belong to an overrule",
    't/a/three: unknown key "verdict"',
  ]);
  assert.equal(inputs.length, 1, "callers must check problems first; nothing is applied when there are any");
  assert.deepEqual(parseReviewFile("by: x").problems, ["the review file needs a `rulings` list"]);
});
