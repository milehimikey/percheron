/** A decision's basis, pinned and checked: pure functions over file text. */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { DecisionRecord } from "../contracts/decision.js";
import { checkBasis, citedLine, isStale, pinBasis, pinLine, standingOf } from "./basis.js";

test("citedLine: a path and a line inside the workspace; nothing else is pinned", () => {
  assert.deepEqual(citedLine("docs/model.md:12"), { path: "docs/model.md", line: 12 });
  assert.deepEqual(citedLine(" slices/my-loans.md:40-44 "), { path: "slices/my-loans.md", line: 40 });
  assert.deepEqual(citedLine("src/Loan.kt:9:3"), { path: "src/Loan.kt", line: 9 });
  // A file in the repository root: the first real run cited `constitution.md:233` and `toolshed.em:40`, and neither was pinned.
  assert.deepEqual(citedLine("constitution.md:233"), { path: "constitution.md", line: 233 });
  assert.deepEqual(citedLine("toolshed.em:40"), { path: "toolshed.em", line: 40 });
  assert.deepEqual(citedLine(".editorconfig:3"), null, "a dot file has no extension to tell it from a rule id");
  for (const not of ["constitution.md", "constitution §4", "https://example.org/a:12", "INV-2", "INV-MYAC-9:2", "/etc/passwd:1", "../other/repo.md:3", "a/../../b.md:3", "doc.md:0", "rule:12", "Makefile:3", "docs/my model.md:3"]) {
    assert.equal(citedLine(not), null, not);
  }
});

const FILE = ["# Model", "", "Loan ids appear in emails to members.", "They are never reused."].join("\n");

test("a pinned line holds while it reads the same, and is told apart when it moves, changes or its file goes", () => {
  const pin = pinLine(FILE, 3)!;
  assert.equal(pin.line, 3);
  assert.equal(standingOf(pin, FILE), "holds");
  assert.equal(standingOf(pin, FILE.replace("Loan ids appear", "    Loan ids appear")), "holds", "re-indenting is not a change");
  assert.equal(standingOf(pin, `A new opening line.\n${FILE}`), "moved");
  assert.equal(standingOf(pin, FILE.replace("emails to members", "letters to members")), "changed");
  assert.equal(standingOf(pin, null), "gone");
  assert.equal(pinLine(FILE, 2), null, "a blank line says nothing to stand on");
  assert.equal(pinLine(FILE, 40), null);
});

const record = (basis: string[]): DecisionRecord => ({
  ref: { kind: "decision", id: "t/a/id-format", version: "1" },
  class: "naming",
  scope: { level: "node", ref: { kind: "node", id: "t/a" } },
  question: "What form do loan ids take?",
  options: [{ id: "uuid", text: "Random UUIDs" }, { id: "slug", text: "Readable slugs" }],
  choice: "uuid",
  basis: basis.map((cite) => ({ cite })),
  confidence: "medium",
  reversibility: "costly",
  claimedDependents: [],
  madeBy: { role: "shaper", run: { kind: "run", id: "r1" } },
  decidedAt: "2026-11-20T04:00:00Z",
});

test("pinBasis then checkBasis: only what was pinned is judged, each file is read once, and a changed line makes the decision stale", async () => {
  let reads = 0;
  const then = async (path: string) => (reads++, path === "docs/model.md" ? FILE : null);
  const { records, missing } = await pinBasis([record(["docs/model.md:3", "docs/model.md:4", "docs/none.md:1", "constitution §4"])], then);
  assert.equal(reads, 2, "one read per file cited");
  assert.deepEqual(records[0]!.basis.map((b) => !!b.pin), [true, true, false, false]);
  assert.deepEqual(missing, ["id-format: basis cites docs/none.md:1, and there is no such file"]);

  const same = await checkBasis(records[0]!, async () => FILE);
  assert.deepEqual(same, [{ cite: "docs/model.md:3", standing: "holds" }, { cite: "docs/model.md:4", standing: "holds" }]);
  assert.equal(isStale(same), false);

  const edited = await checkBasis(records[0]!, async () => `Preface.\n${FILE.replace("never reused", "reused after a year")}`);
  assert.deepEqual(edited, [{ cite: "docs/model.md:3", standing: "moved" }, { cite: "docs/model.md:4", standing: "changed" }]);
  assert.equal(isStale(edited), true, "a line that only moved is not stale; one that reads differently is");
  assert.equal(isStale(await checkBasis(records[0]!, async () => null)), true);
  assert.deepEqual(await checkBasis(record(["constitution §4"]), async () => FILE), [], "a decision with nothing pinned has nothing to go stale");
});
