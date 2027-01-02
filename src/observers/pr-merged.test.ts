import { test } from "node:test";
import assert from "node:assert/strict";

import type { FactSource, LedgerEventRecord } from "../contracts/ledger.js";
import { PrMergedObserver, checkId, refusalOf, subjectOf } from "./pr-merged.js";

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

// ----- a gate the forge can refuse (`failedOn`) -----

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const PR = "github/acme/widgets/pull/7";
const URL7 = "https://github.com/acme/widgets/pull/7";
let delivery = 0;
/** A fact as the ledger service writes one, each from its own delivery. */
const seen = (what: string, attributes: Record<string, string>, uri = URL7): LedgerEventRecord => {
  delivery += 1;
  const at = new Date(Date.UTC(2027, 0, 1, 0, delivery)).toISOString();
  return { at, event: { kind: "fact-observed", subject: { kind: "pullRequest", id: PR }, fact: what, source: { ref: { kind: "source", id: `github/delivery/d${delivery}` }, system: "github", uri, sha256: "0".repeat(64), retrievedAt: at }, attributes } };
};
const ran = (name: string, passed: boolean, head = H1, runId = String(1000 + delivery)): LedgerEventRecord =>
  seen(passed ? "checks-passed" : "checks-failed", { repo: "acme/widgets", headSha: head, checkSha256: checkId(name), runId, conclusion: passed ? "success" : "failure", pulls: "7" }, `https://github.com/acme/widgets/runs/${runId}`);
const reviewed = (what: string, reviewer: string, reviewId: string, head = H1): LedgerEventRecord =>
  seen(what, { repo: "acme/widgets", number: "7", headSha: head, reviewer, reviewId }, `${URL7}#pullrequestreview-${reviewId}`);
const ids = (rs: LedgerEventRecord[]) => rs.map((r) => (r.event.kind === "fact-observed" ? r.event.source.ref.id : ""));

test("failedOn, named checks: nothing is decided until every named check has reported on the head commit", () => {
  const failedOn = { checks: ["test", "lint"] };
  const failedTest = ran("test", false);
  assert.equal(refusalOf([failedTest], failedOn), null, "lint has not reported: one round should answer every failure");
  const lintToo = ran("lint", false);
  const both = refusalOf([failedTest, lintToo], failedOn, { where: URL7 });
  assert.deepEqual(both?.facts, ids([failedTest, lintToo]));
  assert.equal(both?.summary, `${URL7}: test, lint failed on aaaaaaaaaaaa`);
  assert.equal(refusalOf([ran("test", true), ran("lint", true)], failedOn), null, "all passed");
  const one = refusalOf([ran("test", true), ran("lint", false), ran("deploy-preview", false)], failedOn);
  assert.equal(one?.facts.length, 1, "a check the spec does not name does not count");
  assert.match(one!.summary, /: lint failed on/);
  assert.equal(refusalOf([ran("deploy-preview", false)], failedOn), null);
});

test("failedOn, all checks: the first failure on the head commit refuses, whatever it is called", () => {
  const bad = ran("anything", false);
  const r = refusalOf([ran("test", true), bad], { checks: "all" });
  assert.deepEqual(r?.facts, ids([bad]));
  assert.match(r!.summary, /1 check failed on aaaaaaaaaaaa/);
  assert.equal(refusalOf([ran("test", true)], { checks: "all" }), null);
});

test("failedOn: a check that was run again stands as its newest run says", () => {
  const failedOn = { checks: ["test"] };
  assert.equal(refusalOf([ran("test", false), ran("test", true)], failedOn), null, "failed, run again, passed: nothing to answer");
  assert.ok(refusalOf([ran("test", true), ran("test", false)], failedOn), "passed, run again, failed");
  assert.equal(refusalOf([ran("test", false), ran("test", true)], { checks: "all" }), null);
});

test("failedOn: only checks of the head commit count", () => {
  const failedOn = { checks: ["test"] };
  const old = ran("test", false, H1);
  assert.equal(refusalOf([old, ran("test", true, H2)], failedOn), null, "the newest fact is about the commit the pull request is on");
  assert.equal(refusalOf([old], failedOn, { head: H2 }), null, "the controller knows the head, and nothing has reported on it");
  assert.ok(refusalOf([old, ran("test", true, H2)], failedOn, { head: H1 }), "told the head is the older commit, that one is judged");
  assert.equal(refusalOf([ran("test", true, H1), ran("lint", false, H1), ran("test", true, H2)], { checks: ["test", "lint"] }), null, "lint has not reported on the new head");
});

test("failedOn: a fact refuses once, and a new failure names the old ones that still stand", () => {
  const failedOn = { checks: ["test", "lint"] };
  const t = ran("test", false);
  const l = ran("lint", true);
  const first = refusalOf([t, l], failedOn)!;
  assert.deepEqual(first.facts, ids([t]));
  assert.equal(refusalOf([t, l], failedOn, { actedOn: first.facts }), null, "parked again on the same commit with nothing new: it waits");
  const again = ran("test", false);
  assert.deepEqual(refusalOf([t, l, again], failedOn, { actedOn: first.facts })?.facts, ids([again]), "run again and failed again is new");
  const l2 = ran("lint", false);
  assert.deepEqual(refusalOf([t, l, l2], failedOn, { actedOn: first.facts })?.facts, ids([t, l2]), "lint is new; test still stands and is named with it");
});

test("failedOn, reviews: a request for changes stands until its reviewer approves or it is dismissed", () => {
  const failedOn = { reviews: "changes-requested" as const };
  const asked = reviewed("changes-requested", "ann", "11");
  const r = refusalOf([asked], failedOn, { where: URL7 })!;
  assert.deepEqual(r.facts, ids([asked]));
  assert.equal(r.summary, `${URL7}: a review asks for changes`);
  assert.equal(refusalOf([asked, reviewed("approved", "ann", "12")], failedOn), null);
  assert.equal(refusalOf([asked, reviewed("review-dismissed", "ann", "11")], failedOn), null);
  assert.ok(refusalOf([asked, reviewed("approved", "bob", "13")], failedOn), "another reviewer's approval does not withdraw it");
  assert.ok(refusalOf([asked, reviewed("review-dismissed", "bob", "14")], failedOn), "nor does the dismissal of another review");
  assert.ok(refusalOf([asked, ran("test", true, H2)], failedOn), "a push does not withdraw it either");
  assert.equal(refusalOf([asked], failedOn, { actedOn: r.facts }), null, "but it sends the node back once");
  assert.ok(refusalOf([asked, reviewed("changes-requested", "ann", "15")], failedOn, { actedOn: r.facts }), "asked again is new");
  assert.equal(refusalOf([asked], { checks: "all" }), null, "a gate that did not ask for reviews is not refused by one");
});

test("failedOn: what the agent is told is the observer's words, the spec's names and links built from typed fields", () => {
  const r = refusalOf([ran("test", false, H1, "555"), reviewed("changes-requested", "ann", "11")], { checks: ["test"], reviews: "changes-requested" }, { where: URL7 })!;
  assert.match(r.feedback, /The check `test` failed on commit aaaaaaaaaaaa of https:\/\/github\.com\/acme\/widgets\/pull\/7:\n {2}https:\/\/github\.com\/acme\/widgets\/runs\/555/);
  assert.match(r.feedback, /A review of https:\/\/github\.com\/acme\/widgets\/pull\/7 asks for changes:\n {2}https:\/\/github\.com\/acme\/widgets\/pull\/7#pullrequestreview-11/);
  assert.match(r.feedback, /Read it yourself/);
  assert.equal(r.evidence.length, 2);
  assert.ok(!r.feedback.includes("ann"), "not even the reviewer's name");
});

test("pr-merged: a gate without failedOn is never refused, and a merge outranks a failure", async () => {
  const facts = [ran("test", false), reviewed("changes-requested", "ann", "11")];
  const plain = await new PrMergedObserver(source({ [PR]: facts })).check(gate(URL7));
  assert.deepEqual(plain, { satisfied: false, evidence: [] }, "as before: it waits");
  const refusing = { ...gate(URL7), failedOn: { checks: "all" as const, reviews: "changes-requested" as const } };
  const refused = await new PrMergedObserver(source({ [PR]: facts })).check(refusing);
  assert.equal(refused.satisfied, false);
  assert.equal(refused.refused?.facts.length, 2);
  assert.match(refused.refused!.summary, /^https:\/\/github\.com\/acme\/widgets\/pull\/7: 1 check failed on aaaaaaaaaaaa; a review asks for changes$/);
  const merged = await new PrMergedObserver(source({ [PR]: [...facts, fact("merged", "2027-01-02T00:00:00Z")] })).check(refusing);
  assert.equal(merged.satisfied, true);
  assert.equal(merged.refused, undefined, "what was merged was accepted");
  const told = await new PrMergedObserver(source({ [PR]: facts })).check({ ...refusing, actedOn: refused.refused!.facts });
  assert.equal(told.refused, undefined);
});
