import { test } from "node:test";
import assert from "node:assert/strict";

import type { FactSource, LedgerEventRecord } from "../contracts/ledger.js";
import { PrMergedObserver, subjectOf } from "./pr-merged.js";

const fact = (what: string, at: string, attributes: Record<string, string> = {}): LedgerEventRecord => ({
  at,
  event: {
    kind: "fact-observed",
    subject: { kind: "pullRequest", id: "github/acme/widgets/pull/7", version: "a".repeat(40) },
    fact: what,
    source: { ref: { kind: "source", id: `github/delivery/${at}` }, system: "github", uri: "https://github.com/acme/widgets/pull/7", sha256: "0".repeat(64), retrievedAt: at },
    attributes: { repo: "acme/widgets", number: "7", headSha: "a".repeat(40), ...attributes },
  },
});

const source = (bySubject: Record<string, LedgerEventRecord[]>): FactSource & { asked: string[] } => {
  const asked: string[] = [];
  return { asked, facts: async (s) => (asked.push(s), bySubject[s] ?? []) };
};

const gate = (candidate: string, verdicts = ["merged"]) => ({ candidate, verdicts, evidenceRef: "" });

test("pr-merged: a candidate names its subject", () => {
  assert.equal(subjectOf("https://github.com/acme/widgets/pull/7"), "github/acme/widgets/pull/7");
  assert.equal(subjectOf("https://github.com/acme/widgets/pull/7/files"), "github/acme/widgets/pull/7");
  assert.equal(subjectOf("work/add-thing", "acme/widgets"), "github/acme/widgets/branch/work/add-thing");
  assert.equal(subjectOf("work/add-thing"), null, "a branch alone does not say which repository");
  assert.equal(subjectOf("https://gitlab.com/acme/widgets/-/merge_requests/7", "acme/widgets"), null, "a link elsewhere is not read as a branch");
});

test("pr-merged: stays parked until a merged fact exists, then clears with the merge as evidence", async () => {
  const s = source({});
  const observer = new PrMergedObserver(s);
  assert.deepEqual(await observer.check(gate("https://github.com/acme/widgets/pull/7")), { satisfied: false, evidence: [] });
  assert.deepEqual(s.asked, ["github/acme/widgets/pull/7"]);

  const merged = new PrMergedObserver(source({ "github/acme/widgets/pull/7": [fact("merged", "2026-11-13T10:00:00Z", { mergeCommit: "b".repeat(40) })] }));
  const got = await merged.check(gate("https://github.com/acme/widgets/pull/7"));
  assert.equal(got.satisfied, true);
  assert.equal(got.evidence[0]?.ref, "https://github.com/acme/widgets/pull/7");
  assert.match(got.evidence[0]?.summary ?? "", /acme\/widgets#7 merged \(as bbbbbbbbbbbb, head aaaaaaaaaaaa\)/);
});

test("pr-merged: closed without a merge does not clear the gate; a later merge does", async () => {
  const closed = [fact("closed", "2026-11-13T10:00:00Z")];
  assert.equal((await new PrMergedObserver(source({ "github/acme/widgets/pull/7": closed })).check(gate("https://github.com/acme/widgets/pull/7"))).satisfied, false);
  const then = [...closed, fact("merged", "2026-11-13T11:00:00Z")];
  assert.equal((await new PrMergedObserver(source({ "github/acme/widgets/pull/7": then })).check(gate("https://github.com/acme/widgets/pull/7"))).satisfied, true);
});

test("pr-merged: a branch candidate is looked up under the configured repository", async () => {
  const s = source({ "github/acme/widgets/branch/work/add-thing": [fact("merged", "2026-11-13T10:00:00Z")] });
  assert.equal((await new PrMergedObserver(s, { repo: "acme/widgets" }).check(gate("work/add-thing"))).satisfied, true);
  await assert.rejects(new PrMergedObserver(s).check(gate("work/add-thing")), /observers\.pr-merged\.repo/);
});

test("pr-merged: an old merge of a branch with the same name does not clear a new gate", async () => {
  const s = source({
    "github/acme/widgets/branch/work/add-thing": [fact("merged", "2026-11-01T10:00:00Z")],
    "github/acme/widgets/pull/7": [fact("merged", "2026-11-01T10:00:00Z")],
  });
  const observer = new PrMergedObserver(s, { repo: "acme/widgets" });
  const started = { notBefore: "2026-11-13T09:00:00Z" };
  assert.equal((await observer.check({ ...gate("work/add-thing"), ...started })).satisfied, false);
  assert.equal((await observer.check({ ...gate("https://github.com/acme/widgets/pull/7"), ...started })).satisfied, true, "a pull request named by number is exact, whenever it merged");
  s.facts = async () => [fact("merged", "2026-11-01T10:00:00Z"), fact("merged", "2026-11-13T10:00:00Z")];
  assert.equal((await observer.check({ ...gate("work/add-thing"), ...started })).satisfied, true);
});
