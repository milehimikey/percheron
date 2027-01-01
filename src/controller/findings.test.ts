/** Findings as data: the file a reviewing step writes, read into records, and what an engagement's findings add up to. */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { FindingRecord } from "../contracts/finding.js";
import type { LedgerEvent, LedgerEventRecord } from "../contracts/ledger.js";
import { findingsReport, parseFindings } from "./findings.js";

const CLASSES = ["spec-fidelity", "test-honesty", "replay-safety"];

test("parseFindings: a finding is its severity, its class, where it points and what it is held against; the sentence is not kept", () => {
  const parsed = parseFindings(
    [
      "- [resolved] the intent names no actor: slices/my-loans.md:4 now names the member",
      "- [major] [test-honesty] src/LoanTest.kt:40 against slices/my-loans.md:22: the test asserts only that nothing throws",
      "- [model-gap] [Spec-Fidelity] src/Loan.kt:9 against §Invariants INV-2: an empty id is rejected, which the doc never names",
      "",
      "Checked every section of the doc.",
    ].join("\n"),
    CLASSES,
  );
  assert.deepEqual(parsed.findings, [
    { severity: "major", class: "test-honesty", at: "src/LoanTest.kt:40", against: "slices/my-loans.md:22", line: 2 },
    { severity: "model-gap", class: "spec-fidelity", at: "src/Loan.kt:9", against: "§Invariants INV-2", line: 3 },
  ]);
  assert.equal(parsed.resolved, 1);
  assert.deepEqual(parsed.dropped, []);
  assert.ok(!JSON.stringify(parsed.findings).includes("asserts only"), "the sentence stays in the file");
});

test("parseFindings: the verifier's form cites in brackets at the end", () => {
  const parsed = parseFindings("- [blocker] [spec-fidelity] the doc says ids are slugs but uuid stands (cite: slices/my-loans.md:31; toolshed/shape/loan-id)", CLASSES);
  assert.deepEqual(parsed.findings, [{ severity: "blocker", class: "spec-fidelity", against: "slices/my-loans.md:31; toolshed/shape/loan-id", line: 1 }]);
});

test("parseFindings: no citation, no class and an undeclared class are each dropped with the reason", () => {
  const parsed = parseFindings(
    [
      "- [major] [test-honesty] the tests feel thin",
      "- [minor] src/Loan.kt:3 against constitution.md:40: a name",
      "- [minor] [style] src/Loan.kt:3 against constitution.md:40: a name",
      "- [note-conflict] the note says uuid, slices/my-loans.md:31 says slug",
    ].join("\n"),
    CLASSES,
  );
  assert.deepEqual(parsed.findings, []);
  assert.equal(parsed.noteConflicts, 1);
  assert.equal(parsed.dropped.length, 3);
  assert.match(parsed.dropped[0]!, /^line 1 \[major\]: cites nothing/);
  assert.match(parsed.dropped[1]!, /^line 2 \[minor\]: no class: one of spec-fidelity, test-honesty, replay-safety/);
  assert.match(parsed.dropped[2]!, /^line 3 \[minor\]: class "style" is not one of/);
});

test("parseFindings: with no classes declared a class is optional and any is kept; NO FINDINGS and prose are nothing", () => {
  const parsed = parseFindings("- [major] doc.md:12 against §Intent: the intent names no actor\n- [minor] [anything] a.kt:1 against rules.md:2: x");
  assert.deepEqual(parsed.findings, [
    { severity: "major", at: "doc.md:12", against: "§Intent", line: 1 },
    { severity: "minor", class: "anything", at: "a.kt:1", against: "rules.md:2", line: 2 },
  ]);
  assert.deepEqual(parseFindings("NO FINDINGS\n- checked every section\n- [x] a checkbox is not a severity", CLASSES), { findings: [], resolved: 0, noteConflicts: 0, dropped: [] });
});

const at = (minute: number, event: LedgerEvent): LedgerEventRecord => ({ at: new Date(Date.parse("2026-11-20T04:00:00Z") + minute * 60_000).toISOString(), event });
const f = (severity: FindingRecord["severity"], cls: string, against: string): FindingRecord => ({ severity, class: cls, against, line: 1 });
const found = (minute: number, nodeKey: string, stepId: string, findings: FindingRecord[], over: Partial<Extract<LedgerEvent, { kind: "found" }>> = {}) =>
  at(minute, { kind: "found", nodeKey, stepId, findings, ...over });

test("findingsReport: classes by what they cost, a rule cited on two nodes, and what people wrote", () => {
  const report = findingsReport([
    // One node: the critic raises a replay gap twice running, then passes.
    found(1, "my-loans", "critique", [f("blocker", "replay-safety", "constitution.md:88"), f("minor", "spec-fidelity", "slices/my-loans.md:12")]),
    found(2, "my-loans", "review", []),
    found(5, "my-loans", "critique", [f("blocker", "replay-safety", "Constitution.md:88")], { resolved: 1 }),
    found(9, "my-loans", "critique", [], { resolved: 1 }),
    // Another node trips the same rule, and a test that asserts nothing.
    found(3, "my-holds", "critique", [f("major", "replay-safety", "constitution.md:88"), f("major", "test-honesty", "slices/my-holds.md:30")], { dropped: ["line 4 [minor]: cites nothing"] }),
    at(20, { kind: "gate-rejected", nodeKey: "my-holds", stepId: "merge-gate", summary: "the hold should lapse at midnight" }),
    at(21, { kind: "reopened", nodeKey: "my-holds", summary: "lapse at midnight, not after 24h", by: { kind: "actor", id: "human/mikey" } }),
    at(22, { kind: "reopened", nodeKey: "my-loans", summary: "the base moved", by: { kind: "actor", id: "controller/c1" } }),
  ]);
  assert.equal(report.passes, 5);
  assert.equal(report.clean, 2);
  assert.deepEqual(report.total, { findings: 5, blocker: 2, major: 2, minor: 1, modelGap: 0, resolved: 2, noteConflicts: 0, dropped: 1 });
  assert.deepEqual(report.classes.map((c) => [c.class, c.findings, c.failedPasses, c.raisedAgain, c.nodes]), [
    ["replay-safety", 3, 3, 1, ["my-loans", "my-holds"]],
    ["test-honesty", 1, 1, 0, ["my-holds"]],
    ["spec-fidelity", 1, 0, 0, ["my-loans"]],
  ]);
  assert.deepEqual(report.classes[0]!.bySteps, { critique: 3 });
  assert.deepEqual(report.recurring, [{ against: "constitution.md:88", class: "replay-safety", times: 2, nodes: ["my-holds", "my-loans"] }], "raised again on one node is one citation");
  assert.deepEqual(report.dropped, [{ node: "my-holds", step: "critique", why: "line 4 [minor]: cites nothing" }]);
  assert.deepEqual(report.notes.map((n) => [n.node, n.kind, n.note]), [
    ["my-holds", "rejected", "the hold should lapse at midnight"],
    ["my-holds", "reopened", "lapse at midnight, not after 24h"],
  ]);
});

test("findingsReport: a ledger with no findings on it reports none", () => {
  const report = findingsReport([]);
  assert.equal(report.passes, 0);
  assert.deepEqual(report.classes, []);
});
