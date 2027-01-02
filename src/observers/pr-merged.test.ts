import { test } from "node:test";
import assert from "node:assert/strict";

import type { FactSource, LedgerEventRecord } from "../contracts/ledger.js";
import { PrMergedObserver, checkId, headOf, refusalOf, statusId, subjectOf } from "./pr-merged.js";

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
  seen(passed ? "checks-passed" : "checks-failed", { repo: "acme/widgets", headSha: head, report: "check-run", checkSha256: checkId(name), runId, conclusion: passed ? "success" : "failure", pulls: "7" }, `https://github.com/acme/widgets/runs/${runId}`);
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

// ----- commit statuses, pull requests from forks, and deliveries that arrive late -----

const COMMIT1 = `github/acme/widgets/commit/${H1}`;
/** A commit status as the service writes one: a check fact that says `report: status`, its context hashed as a name is, and no pull request. */
const status = (context: string, passed: boolean, head = H1, happenedAt?: string): LedgerEventRecord =>
  seen(
    passed ? "checks-passed" : "checks-failed",
    { repo: "acme/widgets", headSha: head, report: "status", checkSha256: statusId(context), statusId: String(5000 + delivery), conclusion: passed ? "success" : "failure", ...(happenedAt ? { happenedAt } : {}) },
    `https://github.com/acme/widgets/commit/${head}`,
  );
/** The pull request was opened, or pushed to: which commit it is on. */
const headIs = (head: string, what = "opened", more: Record<string, string> = {}): LedgerEventRecord => seen(what, { repo: "acme/widgets", number: "7", headSha: head, ...more });
/** The same fact, as the forge says it happened at `when`. */
const at = (r: LedgerEventRecord, when: string): LedgerEventRecord =>
  r.event.kind === "fact-observed" ? { ...r, event: { ...r.event, attributes: { ...r.event.attributes, happenedAt: when } } } : r;

test("failedOn: a commit status is counted by `statuses`, named by its context", () => {
  const jenkins = status("continuous-integration/jenkins/pr-merge", false);
  const named = refusalOf([jenkins], { statuses: ["continuous-integration/jenkins/pr-merge"] }, { where: URL7 });
  assert.deepEqual(named?.facts, ids([jenkins]));
  assert.equal(named?.summary, `${URL7}: status continuous-integration/jenkins/pr-merge failed on aaaaaaaaaaaa`);
  assert.match(named!.feedback, /The commit status `continuous-integration\/jenkins\/pr-merge` failed on commit aaaaaaaaaaaa of /);
  assert.match(named!.feedback, new RegExp(`\\n {2}https://github\\.com/acme/widgets/commit/${H1}`), "the link is to the commit, whose page lists its statuses");
  assert.equal(refusalOf([jenkins], { statuses: ["test"] }), null, "a status the spec does not name does not count");
  const two = refusalOf([status("ci", true), status("coverage", false), status("lint", false)], { statuses: "all" }, { where: URL7 })!;
  assert.match(two.summary, /: 2 commit statuses failed on aaaaaaaaaaaa$/, "with `all`, a failed status refuses");
  assert.equal(two.feedback.split(`https://github.com/acme/widgets/commit/${H1}`).length, 2, "two statuses of one commit are one link");
  assert.equal(refusalOf([status("ci", false), status("ci", true)], { statuses: "all" }), null, "a context reported again stands as its newest report says");
});

test("failedOn: a status cannot stand in for a check run of the same name, nor a check run for a status", () => {
  // Anyone who can write to the repository can set a status; only an app can make a check run.
  const failedRun = ran("build", false);
  const override = status("build", true);
  assert.deepEqual(refusalOf([failedRun, override], { checks: ["build"] })?.facts, ids([failedRun]), "a later status `build: success` leaves the failed check run standing");
  assert.deepEqual(refusalOf([failedRun, override], { checks: "all" })?.facts, ids([failedRun]), "and under `all`");
  const failedStatus = status("ci", false);
  const run = ran("ci", true);
  assert.deepEqual(refusalOf([failedStatus, run], { statuses: ["ci"] })?.facts, ids([failedStatus]), "a later check run `ci` that passed leaves the failed status standing");
  assert.deepEqual(refusalOf([failedStatus, run], { statuses: "all" })?.facts, ids([failedStatus]));
  // Within a kind the newest report still stands.
  assert.equal(refusalOf([failedRun, override, ran("build", true)], { checks: ["build"] }), null);
  assert.equal(refusalOf([failedStatus, run, status("ci", true)], { statuses: ["ci"] }), null);
});

test("failedOn: a name in one list is not satisfied, or failed, by a report of the other kind", () => {
  assert.equal(refusalOf([ran("ci/jenkins", false)], { statuses: ["ci/jenkins"] }), null, "a named status has not reported: a check run of its name says nothing");
  assert.equal(refusalOf([status("test", false)], { checks: ["test"] }), null, "a named check run has not reported: a status of its name says nothing");
  // A passing report of the other kind does not complete a list either: `lint` failed, and `test` is still waited for.
  assert.equal(refusalOf([ran("lint", false), status("test", true)], { checks: ["test", "lint"] }), null);
  assert.equal(refusalOf([status("a", false), ran("b", true)], { statuses: ["a", "b"] }), null);
  // One name in both lists is two things, and both must report.
  const both = { checks: ["build"], statuses: ["build"] };
  const run = ran("build", true);
  assert.equal(refusalOf([run], both), null);
  const st = status("build", false);
  const r = refusalOf([run, st], both, { where: URL7 })!;
  assert.deepEqual(r.facts, ids([st]));
  assert.equal(r.summary, `${URL7}: status build failed on aaaaaaaaaaaa`);
});

test("failedOn, `all` is per kind: `checks: all` is not refused by a status, nor `statuses: all` by a check run", () => {
  const failedStatus = status("coverage", false);
  const failedRun = ran("test", false);
  assert.equal(refusalOf([failedStatus], { checks: "all" }), null);
  assert.equal(refusalOf([failedRun], { statuses: "all" }), null);
  assert.deepEqual(refusalOf([failedStatus, failedRun], { checks: "all" })?.facts, ids([failedRun]));
  assert.deepEqual(refusalOf([failedStatus, failedRun], { statuses: "all" })?.facts, ids([failedStatus]));
  const r = refusalOf([failedStatus, failedRun], { checks: "all", statuses: "all" }, { where: URL7 })!;
  assert.deepEqual(r.facts, ids([failedRun, failedStatus]));
  assert.equal(r.summary, `${URL7}: 1 check, 1 commit status failed on aaaaaaaaaaaa`);
  assert.match(r.feedback, /\n1 check and 1 commit status failed on commit aaaaaaaaaaaa of /);
});

test("failedOn: named check runs and named statuses wait for each other, and `all` of one kind does not wait for names of the other", () => {
  const failedOn = { checks: ["test"], statuses: ["ci/jenkins"] };
  const run = ran("test", false);
  assert.equal(refusalOf([run], failedOn), null, "the status has not reported");
  assert.deepEqual(refusalOf([run, status("ci/jenkins", true)], failedOn)?.facts, ids([run]));
  const st = status("ci/jenkins", false);
  const both = refusalOf([run, st], failedOn, { where: URL7 })!;
  assert.deepEqual(both.facts, ids([run, st]));
  assert.equal(both.summary, `${URL7}: test, status ci/jenkins failed on aaaaaaaaaaaa`);
  assert.match(both.feedback, /\nThe check `test` and the commit status `ci\/jenkins` failed on commit/);
  // `statuses: all` acts on the first failed status; the named check run is still waited for.
  const mixed = { checks: ["test", "lint"], statuses: "all" as const };
  assert.deepEqual(refusalOf([run, st], mixed)?.facts, ids([st]), "lint has not reported, so `test` is not yet answered");
  const lint = ran("lint", true);
  assert.deepEqual(refusalOf([run, st, lint], mixed, { actedOn: ids([st]) })?.facts, ids([run, st]), "now it is, and the status that still stands is named with it");
});

test("failedOn: a check fact that does not say which kind it is counts in neither list", () => {
  const strip = (r: LedgerEventRecord): LedgerEventRecord => {
    if (r.event.kind !== "fact-observed") return r;
    const { report: _, ...attributes } = r.event.attributes ?? {};
    return { ...r, event: { ...r.event, attributes } };
  };
  const relabel = (r: LedgerEventRecord, report: string): LedgerEventRecord => (r.event.kind === "fact-observed" ? { ...r, event: { ...r.event, attributes: { ...r.event.attributes, report } } } : r);
  for (const failedOn of [{ checks: "all" as const, statuses: "all" as const }, { checks: ["test"], statuses: ["test"] }]) {
    assert.equal(refusalOf([strip(ran("test", false))], failedOn), null);
    assert.equal(refusalOf([strip(status("test", false))], failedOn), null);
    assert.equal(refusalOf([relabel(ran("test", false), "Status")], failedOn), null, "the word is exact");
  }
  // And it does not supersede one that does say.
  const real = ran("test", false);
  assert.deepEqual(refusalOf([real, strip(ran("test", true))], { checks: ["test"] })?.facts, ids([real]));
});

test("failedOn: facts stand in the order the forge says they happened, not the order they arrived in", () => {
  const failedOn = { checks: ["test"] };
  // The check failed at 10:00, was run again and passed at 10:05. The failure's delivery was missed and sent again later.
  const passed = at(ran("test", true), "2026-12-31T10:05:00Z");
  const failedLate = at(ran("test", false), "2026-12-31T10:00:00Z");
  assert.equal(refusalOf([passed, failedLate], failedOn), null, "the failure arrived last and is still the older run");
  assert.equal(refusalOf([passed, failedLate], { checks: "all" }), null);
  // And the other way: the pass is the one that was missed, and the failure is the newer run.
  const failed = at(ran("test", false), "2026-12-31T10:05:00Z");
  const passedLate = at(ran("test", true), "2026-12-31T10:00:00Z");
  assert.deepEqual(refusalOf([failed, passedLate], failedOn)?.facts, ids([failed]));
  // A fact written before the service kept the forge's time is ordered by when it was recorded.
  assert.equal(refusalOf([ran("test", false), ran("test", true)], failedOn), null);
  // Statuses too.
  assert.equal(refusalOf([status("ci", true, H1, "2026-12-31T10:05:00Z"), status("ci", false, H1, "2026-12-31T10:00:00Z")], { statuses: ["ci"] }), null);
});

test("failedOn: a late delivery about an earlier commit does not move the head", () => {
  const failedOn = { checks: ["test"] };
  const moved = at(headIs(H2, "head-moved"), "2026-12-31T10:05:00Z");
  const oldFailure = at(ran("test", false, H1), "2026-12-31T10:00:00Z");
  assert.equal(refusalOf([moved, oldFailure], failedOn), null, "the pull request is on the newer commit, and nothing has reported on it");
  assert.ok(refusalOf([moved, oldFailure, at(ran("test", false, H2), "2026-12-31T10:06:00Z")], failedOn));
});

test("failedOn, reviews: a dismissal counts whichever of it and its review arrived first, and reviews are ordered by when they were handed in", () => {
  const failedOn = { reviews: "changes-requested" as const };
  const dismissal = reviewed("review-dismissed", "ann", "11");
  const asked = reviewed("changes-requested", "ann", "11");
  assert.equal(refusalOf([dismissal, asked], failedOn), null, "the request was delivered late, after its own dismissal");
  const approved = at(reviewed("approved", "ann", "12"), "2026-12-31T10:05:00Z");
  const askedBefore = at(reviewed("changes-requested", "ann", "13"), "2026-12-31T10:00:00Z");
  assert.equal(refusalOf([approved, askedBefore], failedOn), null, "the approval is the newer review");
  assert.ok(refusalOf([at(reviewed("approved", "ann", "14"), "2026-12-31T10:00:00Z"), at(reviewed("changes-requested", "ann", "15"), "2026-12-31T10:05:00Z")], failedOn));
});

test("failedOn: a delivery found under two subjects is one fact", () => {
  const run = ran("test", false);
  const r = refusalOf([run, run], { checks: "all" });
  assert.deepEqual(r?.facts, ids([run]));
  assert.equal(r?.evidence.length, 1);
});

test("pr-merged: a pull request from a fork is refused by the checks of its head commit", async () => {
  // GitHub names no pull request and no branch on a fork's check run, so the service files it under the commit alone.
  const refusing = { ...gate(URL7), failedOn: { checks: ["test"] } };
  const forkRun = ran("test", false);
  const s = source({ [PR]: [headIs(H1, "opened", { fork: "true" })], [COMMIT1]: [forkRun] });
  const got = await new PrMergedObserver(s).check(refusing);
  assert.deepEqual(s.asked, [PR, COMMIT1], "the pull request says which commit it is on, and that commit is asked about");
  assert.deepEqual(got.refused?.facts, ids([forkRun]));
  assert.match(got.refused!.summary, /: test failed on aaaaaaaaaaaa$/);

  // The controller knows the head: no fact about the pull request is needed.
  const known = source({ [COMMIT1]: [forkRun] });
  assert.deepEqual((await new PrMergedObserver(known).check({ ...refusing, head: H1 })).refused?.facts, ids([forkRun]));
  assert.deepEqual(known.asked, [PR, COMMIT1]);

  // Nothing says which commit: the gate waits, as a named check that never reports leaves it waiting.
  const unknown = source({ [COMMIT1]: [forkRun] });
  assert.deepEqual(await new PrMergedObserver(unknown).check(refusing), { satisfied: false, evidence: [] });
  assert.deepEqual(unknown.asked, [PR]);

  // The pull request was pushed to: the old commit's failure no longer counts.
  const pushed = source({ [PR]: [headIs(H1, "opened"), headIs(H2, "head-moved")], [COMMIT1]: [forkRun] });
  assert.equal((await new PrMergedObserver(pushed).check(refusing)).refused, undefined);
  assert.deepEqual(pushed.asked, [PR, `github/acme/widgets/commit/${H2}`]);
});

test("pr-merged: a commit status reaches the gate by the head commit, for a branch candidate too", async () => {
  const refusing = { ...gate(URL7), failedOn: { checks: ["test"], statuses: ["ci/jenkins"] } };
  const run = ran("test", true);
  const jenkins = status("ci/jenkins", false);
  // The check run names the pull request and is found both ways; the status is found by the commit only.
  const got = await new PrMergedObserver(source({ [PR]: [run], [COMMIT1]: [run, jenkins] })).check(refusing);
  assert.deepEqual(got.refused?.facts, ids([jenkins]));
  assert.equal(got.refused?.evidence.length, 1);

  const branch = "github/acme/widgets/branch/work/add-thing";
  const byBranch = source({ [branch]: [run], [COMMIT1]: [run, jenkins] });
  const viaBranch = await new PrMergedObserver(byBranch, { repo: "acme/widgets" }).check({ ...refusing, candidate: "work/add-thing" });
  assert.deepEqual(viaBranch.refused?.facts, ids([jenkins]));
  assert.deepEqual(byBranch.asked, [branch, COMMIT1]);
});

test("pr-merged: the head commit is asked about only by a gate that counts checks", async () => {
  const facts = [headIs(H1), ran("test", false)];
  const plain = source({ [PR]: facts, [COMMIT1]: [ran("test", false)] });
  assert.deepEqual(await new PrMergedObserver(plain).check({ ...gate(URL7), head: H1 }), { satisfied: false, evidence: [] }, "without `failedOn` a gate behaves as in 0.0.7");
  assert.deepEqual(plain.asked, [PR]);
  const reviewsOnly = source({ [PR]: facts, [COMMIT1]: [ran("test", false)] });
  assert.equal((await new PrMergedObserver(reviewsOnly).check({ ...gate(URL7), head: H1, failedOn: { reviews: "changes-requested" } })).refused, undefined);
  assert.deepEqual(reviewsOnly.asked, [PR]);
  const merged = source({ [PR]: [...facts, fact("merged", "2027-01-02T00:00:00Z")], [COMMIT1]: [ran("test", false)] });
  assert.equal((await new PrMergedObserver(merged).check({ ...gate(URL7), head: H1, failedOn: { checks: "all" } })).satisfied, true);
  assert.deepEqual(merged.asked, [PR], "a merge outranks a failure, and nothing more is asked");
});

test("failedOn: a report recorded a second time under another delivery id sends nobody back again", () => {
  // The delivery id is not under the signature: a body sent again under a new id is a second fact about the same run.
  const failedOn = { checks: ["test"], reviews: "changes-requested" as const };
  const run = at(ran("test", false, H1, "777"), "2026-12-31T10:00:00Z");
  const asked = at(reviewed("changes-requested", "ann", "11"), "2026-12-31T10:01:00Z");
  const first = refusalOf([run, asked], failedOn)!;
  assert.deepEqual(first.facts, ids([run, asked]));
  const copy = (r: LedgerEventRecord, id: string): LedgerEventRecord =>
    r.event.kind === "fact-observed" ? { ...r, at: "2027-01-03T00:00:00Z", event: { ...r.event, source: { ...r.event.source, ref: { kind: "source", id } } } } : r;
  const replayed = [run, asked, copy(run, "github/delivery/replay-1"), copy(asked, "github/delivery/replay-2")];
  assert.equal(refusalOf(replayed, failedOn, { actedOn: first.facts }), null, "the first report of each stands, and the node was sent back on those");
  assert.deepEqual(refusalOf(replayed, failedOn)?.facts, first.facts);
  // The same run reported again with another result or at another time is a new report (an app may update its check run).
  const updated = at(ran("test", false, H1, "777"), "2026-12-31T10:30:00Z");
  assert.deepEqual(refusalOf([run, updated], { checks: ["test"] }, { actedOn: first.facts })?.facts, ids([updated]));
});

// ----- what the review of pull request #32 found -----

test("failedOn: a copy of a report that does not say its kind does not hide the copy that does", () => {
  // The same run, result, commit and time under two delivery ids; the one recorded first has no `report`.
  const labelled = at(ran("build", false, H1, "7"), "2026-12-31T10:00:00Z");
  const unlabelled: LedgerEventRecord = (() => {
    if (labelled.event.kind !== "fact-observed") return labelled;
    const { report: _, ...attributes } = labelled.event.attributes ?? {};
    return { at: "2026-12-31T10:00:01Z", event: { ...labelled.event, attributes, source: { ...labelled.event.source, ref: { kind: "source", id: "github/delivery/unlabelled" } } } };
  })();
  for (const failedOn of [{ checks: ["build"] }, { checks: "all" as const }]) {
    assert.deepEqual(refusalOf([unlabelled, labelled], failedOn)?.facts, ids([labelled]), "the one that can be counted is");
    assert.deepEqual(refusalOf([labelled, unlabelled], failedOn)?.facts, ids([labelled]), "whichever was handed over first");
    assert.equal(refusalOf([unlabelled, labelled], failedOn, { actedOn: ids([labelled]) }), null, "and it sends the node back once");
    assert.equal(refusalOf([unlabelled], failedOn), null, "alone, the one that does not say counts under neither list");
  }
  // Two copies that both say their kind are still one report.
  const copy: LedgerEventRecord = labelled.event.kind === "fact-observed" ? { at: "2027-01-03T00:00:00Z", event: { ...labelled.event, source: { ...labelled.event.source, ref: { kind: "source", id: "github/delivery/copy" } } } } : labelled;
  assert.equal(refusalOf([labelled, copy], { checks: ["build"] }, { actedOn: ids([labelled]) }), null);
});

test("failedOn: no more new failures are acted on than the caller can remember, and the rest are counted", () => {
  const failed = [status("a", false), status("b", false), status("c", false)];
  const all = { statuses: "all" as const };
  assert.deepEqual(refusalOf(failed, all)?.facts, ids(failed), "no limit given: every one");
  const two = refusalOf(failed, all, { room: 2, where: URL7 })!;
  assert.deepEqual(two.facts, ids(failed.slice(0, 2)));
  assert.equal(two.summary, `${URL7}: 2 commit statuses failed on aaaaaaaaaaaa; 1 more not acted on`);
  assert.match(two.feedback, /\n1 more failure stands on https:\/\/github\.com\/acme\/widgets\/pull\/7 and is not listed here/);
  assert.equal(two.evidence.length, 2);
  // Parked again: the two are remembered, and there is room for none. The third does not refuse, now or later.
  assert.equal(refusalOf(failed, all, { room: 0, actedOn: two.facts }), null);
  assert.equal(refusalOf(failed, all, { room: 0 }), null, "with no room nothing new refuses");
  // Room again: the one left out is new, and those already told are named with it without taking room.
  assert.deepEqual(refusalOf(failed, all, { room: 1, actedOn: two.facts })?.facts, ids(failed));
  // Named lists and reviews the same.
  const named = refusalOf([ran("test", false), status("ci", false), reviewed("changes-requested", "ann", "11")], { checks: ["test"], statuses: ["ci"], reviews: "changes-requested" }, { room: 1 })!;
  assert.equal(named.facts.length, 1);
  assert.match(named.summary, /: test failed on aaaaaaaaaaaa; 2 more not acted on$/);
  // An agent is not handed hundreds of links: the ledger's evidence has every one.
  const many = Array.from({ length: 30 }, (_, i) => ran(`job-${i}`, false, H1, String(9000 + i)));
  const r = refusalOf(many, { checks: "all" })!;
  assert.equal(r.evidence.length, 30);
  assert.equal(r.feedback.split("/runs/").length - 1, 20);
  assert.match(r.feedback, /\n {2}and 10 more, listed on the pull request\n/);
});

test("failedOn: a status context is compared without regard to case, as the forge compares it; a check run's name is exact", () => {
  // GitHub's REST documentation on a status's `context`: "This field is case-insensitive".
  assert.equal(statusId("CI/Jenkins"), statusId("ci/jenkins"));
  assert.equal(statusId("CI/Jenkins"), "308ee9e23ccb6e85f336ba7c49ee9eb7ed7f7c6a1f30dcf82d858a8b926f0e30", "the service's test holds it to the same hashes");
  assert.equal(statusId("Build/ÉTÉ"), "881238b601250257c3ec642df634c94e596e1d4de4f352871d7cdc03fbf2d854");
  assert.equal(statusId("ΟΔΟΣ"), "3a2c9e1f2803431e23ed51a84e18ba04188301f1911b75310e9704974aebe4e8");
  assert.equal(statusId("İstanbul"), "4a4df120f7d1f3c286f58651abfcec2aade892ace635f96f02b946c96e6e1f86");
  assert.notEqual(checkId("Build"), checkId("build"));

  const failedFirst = [status("ci/jenkins", false), status("CI/Jenkins", true)];
  assert.equal(refusalOf(failedFirst, { statuses: ["ci/jenkins"] }), null, "one context, reported again and passed");
  assert.equal(refusalOf(failedFirst, { statuses: "all" }), null);
  const upper = status("CI/Jenkins", false);
  assert.deepEqual(refusalOf([upper], { statuses: ["ci/jenkins"] })?.facts, ids([upper]), "the named context has reported, in another case");
  assert.deepEqual(refusalOf([upper], { statuses: ["Ci/JENKINS"] }, { where: URL7 })?.summary, `${URL7}: status Ci/JENKINS failed on aaaaaaaaaaaa`, "and is told in the spec's own words");
  // Check runs are not folded: `Build` and `build` are two checks.
  assert.equal(refusalOf([ran("Build", false)], { checks: ["build"] }), null);
  assert.ok(refusalOf([ran("build", false), ran("Build", true)], { checks: ["build"] }));
  assert.ok(refusalOf([ran("build", false), ran("Build", true)], { checks: "all" }));
});

// ----- what the review of pull request #31 found -----

/** The same fact, recorded at `when`. */
const recordedAt = (r: LedgerEventRecord, when: string): LedgerEventRecord => ({ ...r, at: when });

test("failedOn: a time later than the record is not believed, so a run dated in the future does not outlast real ones", () => {
  // `completed_at` is written by whoever made the check run. A thing cannot have happened after it was recorded.
  const planted = at(recordedAt(ran("build", true), "2027-01-01T01:00:00Z"), "2099-01-01T00:00:00Z");
  const real = at(recordedAt(ran("build", false), "2027-01-01T02:00:00Z"), "2027-01-01T01:59:00Z");
  assert.deepEqual(refusalOf([planted, real], { checks: ["build"] })?.facts, ids([real]), "a named list");
  assert.deepEqual(refusalOf([planted, real], { checks: "all" })?.facts, ids([real]), "and `all`");
  assert.deepEqual(refusalOf([real, planted], { checks: ["build"] })?.facts, ids([real]), "whichever way they are handed over");
  // Nor does it hold the head on its commit after the pull request was pushed to.
  const moved = at(recordedAt(headIs(H2, "head-moved"), "2027-01-01T03:00:00Z"), "2027-01-01T02:59:00Z");
  assert.equal(headOf([planted, moved]), H2);
  assert.equal(refusalOf([planted, real, moved], { checks: ["build"] }), null, "nothing has reported on the new head");
});

test("failedOn: a dismissal does not say which commit the pull request is on", () => {
  // A dismissal carries no time of its own and the head the pull request had when it was made; it can arrive late.
  const moved = at(headIs(H2, "head-moved"), "2026-12-31T10:05:00Z");
  const dismissal = reviewed("review-dismissed", "ann", "11", H1);
  assert.equal(headOf([moved, dismissal]), H2);
  const failedOnNew = at(ran("test", false, H2), "2026-12-31T10:06:00Z");
  assert.deepEqual(refusalOf([moved, failedOnNew, dismissal], { checks: ["test"] })?.facts, ids([failedOnNew]));
});

test("failedOn: two reports of one moment stand in the order they were recorded, whichever read they came from", async () => {
  // Two runs of the check `build`, one passed and one failed, in the same second; the pass was recorded first.
  const when = "2026-12-31T10:00:00Z";
  const passed = at(recordedAt(ran("build", true), "2027-01-01T05:00:00Z"), when);
  const failed = at(recordedAt(ran("build", false), "2027-01-01T05:00:01Z"), when);
  assert.deepEqual(refusalOf([failed, passed], { checks: ["build"] })?.facts, ids([failed]), "the failure was recorded last and is handed over first");
  // Through the observer: the failed run names the pull request, so it is in the first read; the other (a run that names none) only in the second.
  const got = await new PrMergedObserver(source({ [PR]: [failed], [COMMIT1]: [passed, failed] })).check({ ...gate(URL7), head: H1, failedOn: { checks: ["build"] } });
  assert.deepEqual(got.refused?.facts, ids([failed]));
  const other = await new PrMergedObserver(source({ [PR]: [at(recordedAt(ran("build", true), "2027-01-01T05:00:01Z"), when)], [COMMIT1]: [at(recordedAt(ran("build", false), "2027-01-01T05:00:00Z"), when)] })).check({ ...gate(URL7), head: H1, failedOn: { checks: ["build"] } });
  assert.equal(other.refused, undefined, "and the other way round the pass is the newer record");
});

test("failedOn: one report sends a node back once, whatever was recorded between it and its copy", () => {
  // The failure (acted on), a pass by another run of the check, and the failure's body again under a new delivery id: all in one second.
  const when = "2026-12-31T10:00:00Z";
  const failure = at(recordedAt(ran("test", false, H1, "901"), "2027-01-01T06:00:00Z"), when);
  const pass = at(recordedAt(ran("test", true, H1, "902"), "2027-01-01T06:00:01Z"), when);
  const replay: LedgerEventRecord = failure.event.kind === "fact-observed" ? { at: "2027-01-01T06:00:02Z", event: { ...failure.event, source: { ...failure.event.source, ref: { kind: "source", id: "github/delivery/replay-9" } } } } : failure;
  const acted = ids([failure]);
  for (const checks of [["test"], "all"] as const) {
    assert.equal(refusalOf([failure, pass, replay], { checks: checks as string[] | "all" }, { actedOn: acted }), null, String(checks));
    assert.equal(refusalOf([failure, pass, replay], { checks: checks as string[] | "all" }), null, "the copy is the report that the pass superseded");
  }
  // A copy handed over before its original (the original is older than `notBefore`, so it comes only with the commit's facts).
  assert.equal(refusalOf([replay, failure], { checks: ["test"] }, { actedOn: acted }), null);
  // Reviews the same.
  const asked = at(recordedAt(reviewed("changes-requested", "ann", "21"), "2027-01-01T06:00:00Z"), when);
  const approved = at(recordedAt(reviewed("approved", "ann", "22"), "2027-01-01T06:00:01Z"), when);
  const askedAgain: LedgerEventRecord = asked.event.kind === "fact-observed" ? { at: "2027-01-01T06:00:02Z", event: { ...asked.event, source: { ...asked.event.source, ref: { kind: "source", id: "github/delivery/replay-10" } } } } : asked;
  assert.equal(refusalOf([asked, approved, askedAgain], { reviews: "changes-requested" }, { actedOn: ids([asked]) }), null);
});

test("pr-merged: a branch candidate with `notBefore` is judged by its head commit's checks, and not by an older use of the name", async () => {
  const branch = "github/acme/widgets/branch/work/add-thing";
  const old = recordedAt(ran("test", false, H2), "2026-11-01T10:00:00Z"); // another pull request once had this branch name
  const oldHead = recordedAt(headIs(H2), "2026-11-01T09:00:00Z");
  const run = recordedAt(ran("test", false, H1), "2027-01-01T08:00:00Z");
  const jenkins = recordedAt(status("ci/jenkins", false), "2027-01-01T08:01:00Z");
  const refusing = { ...gate("work/add-thing"), notBefore: "2027-01-01T07:00:00Z", failedOn: { checks: ["test"], statuses: ["ci/jenkins"] } };
  const s = source({ [branch]: [oldHead, old, run], [COMMIT1]: [run, jenkins], [`github/acme/widgets/commit/${H2}`]: [old] });
  const got = await new PrMergedObserver(s, { repo: "acme/widgets" }).check(refusing);
  assert.deepEqual(s.asked, [branch, COMMIT1], "the head is the one a fact since `notBefore` names");
  assert.deepEqual(got.refused?.facts, ids([run, jenkins]));
  // Only the old use of the name is on record: nothing says which commit this work is on, and the gate waits.
  const stale = source({ [branch]: [oldHead, old], [`github/acme/widgets/commit/${H2}`]: [old] });
  assert.equal((await new PrMergedObserver(stale, { repo: "acme/widgets" }).check(refusing)).refused, undefined);
  assert.deepEqual(stale.asked, [branch]);
  // A check of the head commit that was recorded before `notBefore` still counts when it is asked for by the commit.
  const early = recordedAt(ran("test", false, H1), "2027-01-01T06:00:00Z");
  const byCommit = source({ [branch]: [early], [COMMIT1]: [early] });
  const known = await new PrMergedObserver(byCommit, { repo: "acme/widgets" }).check({ ...refusing, head: H1, failedOn: { checks: ["test"] } });
  assert.deepEqual(known.refused?.facts, ids([early]));
});

test("pr-merged: two pull requests on one commit are each refused by its checks, and each once", async () => {
  const PR8 = "github/acme/widgets/pull/8";
  const URL8 = "https://github.com/acme/widgets/pull/8";
  const failed = status("ci/jenkins", false);
  const facts = { [PR]: [headIs(H1)], [PR8]: [seen("opened", { repo: "acme/widgets", number: "8", headSha: H1 })], [COMMIT1]: [failed] };
  const refusing = (candidate: string) => ({ ...gate(candidate), failedOn: { statuses: ["ci/jenkins"] } });
  const seven = await new PrMergedObserver(source(facts)).check(refusing(URL7));
  const eight = await new PrMergedObserver(source(facts)).check(refusing(URL8));
  assert.deepEqual(seven.refused?.facts, ids([failed]));
  assert.deepEqual(eight.refused?.facts, ids([failed]));
  assert.match(seven.refused!.summary, /pull\/7: /);
  assert.match(eight.refused!.summary, /pull\/8: /);
  assert.equal((await new PrMergedObserver(source(facts)).check({ ...refusing(URL8), actedOn: eight.refused!.facts })).refused, undefined);
});
