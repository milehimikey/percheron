/**
 * PrMergedObserver: the gate clears when the forge has said the pull request
 * was merged. Nothing here asks the forge. A signed delivery reached the
 * ledger service, a translator there turned it into a fact, and this reads
 * the fact. So the controller needs no checkout and no forge credential, and
 * a squash or rebase merge counts, which an ancestry test on a branch misses.
 *
 * The candidate is a pull request URL, or a branch name when `repo` is
 * configured. A number is never reused; a branch name can be, so a fact found
 * by branch counts only if it was seen after the node began its work.
 *
 * A gate whose spec sets `failedOn` can also be refused by what the forge
 * reported: checks that failed, a review that asks for changes. The rules are
 * in `refusalOf`. A merge outranks both: work that was merged was accepted.
 *
 * Checks are joined to the pull request by its head commit. The service
 * files a check run under a pull request only when the forge named one, and
 * it names none for a pull request from a fork, nor for any commit status.
 * So the facts about the head commit itself are read too: see `check`.
 */

import { createHash } from "node:crypto";

import type { AcceptanceObserver, AcceptanceSpec, FactSource, GateFailedOn, GateRefusal, LedgerEventRecord } from "../contracts/ledger.js";
import type { Artifact } from "../contracts/core.js";

export interface PrMergedConfig {
  /** `owner/name`. Needed only when the gate's candidate is a branch name. */
  repo?: string;
}

const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/;

/** The fact subject a candidate names, or null when it names none. */
export function subjectOf(candidate: string, repo?: string): string | null {
  const url = PR_URL.exec(candidate.trim());
  if (url) return `github/${url[1]}/pull/${url[2]}`;
  if (/^[a-z]+:\/\//i.test(candidate)) return null; // a link to somewhere this observer does not know
  return repo ? `github/${repo}/branch/${candidate.trim()}` : null;
}

type Fact = Extract<LedgerEventRecord["event"], { kind: "fact-observed" }>;
const CHECK_FACTS = ["checks-passed", "checks-failed"];
const REVIEW_FACTS = ["changes-requested", "approved", "review-dismissed"];
/** Facts that say which commit a pull request is on, besides the checks and reviews that carry it. */
const HEAD_FACTS = ["opened", "head-moved"];

/**
 * When the thing happened, in milliseconds: the time the delivery gave, and
 * never later than when the fact was recorded. The time of a check run is
 * written by whoever made the run (an app, a workflow), and a thing cannot
 * have happened after the service wrote it down; unbounded, a run dated in
 * the future would stand over every real one after it. The bound is applied
 * here, by the reader, and not where the fact is written, so that it holds
 * for facts already recorded, does not rest on every writer applying it, and
 * leaves on record what the delivery said. Where the delivery gave no time,
 * it is when the fact was recorded.
 */
const happened = (r: LedgerEventRecord): number => {
  const recorded = Date.parse(r.at);
  const said = r.event.kind === "fact-observed" ? Date.parse(r.event.attributes?.["happenedAt"] ?? "") : NaN;
  if (Number.isNaN(said)) return recorded;
  return Number.isNaN(recorded) ? said : Math.min(said, recorded);
};

/**
 * Facts in the order the things happened, each delivery once. Deliveries can
 * arrive late or out of order (one sent again after the service was down),
 * so arrival says nothing about which of two runs of a check is the newer.
 * Two facts of the same moment are in the order they were recorded, and only
 * then in the order they were handed over: the facts of two subjects are
 * handed over one list after the other.
 */
export function inOrder(records: readonly LedgerEventRecord[]): LedgerEventRecord[] {
  const seen = new Set<string>();
  const once = records.filter((r) => {
    if (r.event.kind !== "fact-observed") return true;
    const id = r.event.source.ref.id;
    return seen.has(id) ? false : (seen.add(id), true);
  });
  return once
    .map((r, i) => ({ r, i, t: happened(r) || 0, at: Date.parse(r.at) || 0 }))
    .sort((a, b) => (a.t !== b.t ? a.t - b.t : a.at !== b.at ? a.at - b.at : a.i - b.i))
    .map((x) => x.r);
}

/**
 * What one report is, whichever delivery carried it: one run, status or
 * review, with one result, one commit and one time. Null for a fact that
 * cannot be told from another this way (it has no id, or no time).
 *
 * A delivery's id is not under its signature, so a body sent a second time
 * under another id is a second fact about the same report.
 *
 * Which kind of report a check fact says it is (`report`) is part of what it
 * is. So a fact that does not say, written by a service older than the word,
 * is not a copy of one that does: it counts under neither list and hides
 * nothing. Were the first copy recorded to stand for both, the one that
 * cannot be counted would swallow the one that can.
 */
function reportOf(f: Fact): string | null {
  const a = f.attributes ?? {};
  const id = (["runId", "statusId", "reviewId"] as const).find((k) => a[k]);
  return id && a["happenedAt"] ? [f.fact, a["report"] ?? "", id, a[id], a["headSha"] ?? "", a["happenedAt"]].join("|") : null;
}

/**
 * Facts in order, each report once: the copy recorded first, with the
 * delivery ids of all its copies. A node sent back on any of them has been
 * sent back on the report.
 */
function reports(records: readonly LedgerEventRecord[]): { seen: Fact[]; deliveries: (f: Fact) => string[] } {
  const first = new Map<string, Fact>();
  const ids = new Map<Fact, string[]>();
  const seen: Fact[] = [];
  for (const r of inOrder(records)) {
    if (r.event.kind !== "fact-observed") continue;
    const f = r.event;
    const key = reportOf(f);
    const original = key ? first.get(key) : undefined;
    if (original) {
      ids.get(original)!.push(f.source.ref.id);
      continue;
    }
    if (key) first.set(key, f);
    ids.set(f, [f.source.ref.id]);
    seen.push(f);
  }
  return { seen, deliveries: (f) => ids.get(f) ?? [f.source.ref.id] };
}

/**
 * The commit the newest fact about a pull request says it is on. A dismissal
 * is not asked: it has no time of its own and carries the commit the pull
 * request was on when it was made, so one that is delivered late would say
 * the head had gone back.
 */
export function headOf(facts: readonly LedgerEventRecord[]): string | undefined {
  for (const r of [...inOrder(facts)].reverse()) {
    if (r.event.kind !== "fact-observed") continue;
    const sha = r.event.attributes?.["headSha"];
    if (sha && r.event.fact !== "review-dismissed" && [...CHECK_FACTS, ...REVIEW_FACTS, ...HEAD_FACTS].includes(r.event.fact)) return sha;
  }
  return undefined;
}

/**
 * The two kinds of report on a commit, and the list of the gate's `failedOn`
 * that counts each. A fact says which it is in `report`, a word the ledger
 * service writes. Only an app can make a check run; anyone who can write to
 * the repository can set a status. So the two are never read as one: each
 * kind has its own names, its own newest report per name, and its own list.
 */
const KINDS = [
  { kind: "check-run", key: "checks", one: "check", many: "checks", id: (name: string) => checkId(name) },
  { kind: "status", key: "statuses", one: "commit status", many: "commit statuses", id: (context: string) => statusId(context) },
] as const;

/** Which kind of report a check fact is, or null when it does not say: such a fact counts in neither list. */
const kindOf = (f: Fact): (typeof KINDS)[number]["kind"] | null => KINDS.find((k) => k.kind === f.attributes?.["report"])?.kind ?? null;

/** A check's name as the ledger service keeps it: hashed, because the name is worded by whoever wrote the workflow. */
export const checkId = (name: string): string => createHash("sha256").update(name, "utf8").digest("hex");

/**
 * A status context as GitHub compares one: without regard to case (its REST
 * documentation says of `context`, "This field is case-insensitive"). The
 * service folds a context the same way before it hashes it. A check run's
 * name is not folded: the documentation does not say its case is ignored.
 */
export const foldContext = (context: string): string => context.toLowerCase();

/** A status's context as the ledger service keeps it: folded, then hashed as a check run's name is. */
export const statusId = (context: string): string => checkId(foldContext(context));

/**
 * Does what the forge has reported refuse the work, under the gate's
 * `failedOn`? `facts` are everything recorded about the pull request and
 * about its head commit, in any order: they are put in the order the forge
 * says the things happened, and no later than they were recorded.
 *
 * Checks. Only reports on the head commit count: `head` when the controller
 * knows it, else the commit the newest fact is about. A report is a check
 * run or a commit status, and the two are kept apart: `checks` counts check
 * runs by name, `statuses` counts commit statuses by context, and a report
 * of one kind is never read for a name of the other. Within a kind, a name
 * reported again stands as its newest report says, by when it finished.
 * With lists of names, nothing is decided until every named check run and
 * every named status has reported on the head commit, so that one round
 * answers every failure; then any that failed refuses. With `all` there is
 * no knowing when the last has reported, so the first of that kind that
 * failed refuses, and the other kind is not looked at unless its own list
 * asks.
 *
 * Reviews. A request for changes stands until its reviewer approves or the
 * review is dismissed, whatever has been pushed since. A dismissal names the
 * review it dismisses, so it counts whichever of the two arrived first.
 *
 * One report under two delivery ids (a body sent again by someone other
 * than the forge) is one report: the copy recorded first is the one read,
 * wherever the other falls, and a node sent back on either has been sent
 * back on the report.
 *
 * A fact refuses once: those in `actedOn` are left out, so a node sent back
 * and parked again is not sent back by what it was already told. A refusal
 * names every failure that stands, old ones too, as long as one is new.
 *
 * `room` is how many more facts the caller can remember having acted on.
 * No more new failures than that are acted on; the rest are counted in the
 * refusal and left for a person. With no room, nothing new refuses.
 */
export function refusalOf(facts: readonly LedgerEventRecord[], failedOn: GateFailedOn, opts: { head?: string; actedOn?: readonly string[]; room?: number; where?: string } = {}): GateRefusal | null {
  const { seen, deliveries } = reports(facts);
  const acted = new Set(opts.actedOn ?? []);
  const fresh = (f: Fact) => !deliveries(f).some((id) => acted.has(id));
  const where = opts.where ?? "the pull request";
  const head = opts.head ?? headOf(facts);
  type Kind = (typeof KINDS)[number];
  /** The failures that stand, in the order they are told: check runs, statuses, reviews. */
  const standing: { f: Fact; k?: Kind; name?: string }[] = [];

  if (failedOn.checks || failedOn.statuses) {
    // Per kind and per name, the newest report on the head commit. The kind is in the key, so a status
    // never takes the place of a check run of its name, nor a check run the place of a status.
    const newest = new Map<string, Fact>();
    const unnamed = (f: Fact) => (f.attributes!["runId"] ? `run/${f.attributes!["runId"]}` : f.attributes!["statusId"] ? `status/${f.attributes!["statusId"]}` : `fact/${f.source.ref.id}`);
    for (const f of seen) {
      const kind = CHECK_FACTS.includes(f.fact) ? kindOf(f) : null;
      if (kind && f.attributes!["headSha"] === head) newest.set(`${kind}|${f.attributes!["checkSha256"] ?? unnamed(f)}`, f);
    }
    const asked = KINDS.flatMap((k) => (failedOn[k.key] ? [{ k, list: failedOn[k.key]! }] : []));
    // Named ones, of both kinds, are answered together: nothing until every one has reported.
    const named = asked.flatMap(({ k, list }) => (list === "all" ? [] : list.map((name) => ({ k, name, f: newest.get(`${k.kind}|${k.id(name)}`) }))));
    const bad = named.every((n) => n.f) ? named.filter((n) => n.f!.fact === "checks-failed") : [];
    for (const { k, list } of asked) {
      if (list === "all") standing.push(...[...newest.entries()].filter(([key, f]) => key.startsWith(`${k.kind}|`) && f.fact === "checks-failed").map(([, f]) => ({ f, k })));
      else standing.push(...bad.filter((n) => n.k === k).map((n) => ({ f: n.f!, k, name: n.name })));
    }
  }

  if (failedOn.reviews === "changes-requested") {
    const asked = new Map<string, Fact>(); // per reviewer, the request that stands
    const dismissed = new Set(seen.filter((f) => f.fact === "review-dismissed").flatMap((f) => (f.attributes?.["reviewId"] ? [f.attributes["reviewId"]] : [])));
    for (const f of seen) {
      if (f.fact !== "changes-requested" && f.fact !== "approved") continue;
      const who = f.attributes?.["reviewer"] ?? `review/${f.attributes?.["reviewId"] ?? f.source.ref.id}`;
      if (f.fact === "approved") asked.delete(who);
      else if (!dismissed.has(f.attributes?.["reviewId"] ?? "")) asked.set(who, f);
    }
    standing.push(...[...asked.values()].map((f) => ({ f })));
  }

  // Only as many new failures are acted on as the caller can remember having acted on. The rest are left
  // out and counted: acted on without being remembered, one of them would send the node back a second time.
  let room = opts.room ?? Infinity;
  const told = standing.filter(({ f }) => !fresh(f) || room-- > 0);
  const more = standing.length - told.length;
  if (!told.some(({ f }) => fresh(f))) return null;

  const parts: string[] = [];
  const tell: string[] = [];
  const failed = told.filter((t) => t.k);
  if (failed.length) {
    const short: string[] = [];
    const long: string[] = [];
    for (const k of KINDS) {
      const mine = failed.filter((t) => t.k === k);
      if (!mine.length) continue;
      if (mine[0]!.name === undefined) {
        // A check no spec named is counted and linked, never named.
        const count = `${mine.length} ${mine.length === 1 ? k.one : k.many}`;
        short.push(count);
        long.push(count);
      } else {
        // The names are the spec's own words.
        short.push(`${k.kind === "status" ? `${mine.length === 1 ? "status" : "statuses"} ` : ""}${mine.map((t) => t.name).join(", ")}`);
        long.push(`the ${mine.length === 1 ? k.one : k.many} ${mine.map((t) => `\`${t.name}\``).join(", ")}`);
      }
    }
    const commit = (head ?? "").slice(0, 12);
    const said = long.join(" and ");
    parts.push(`${short.join(", ")} failed on ${commit}`);
    tell.push(`${said[0]!.toUpperCase()}${said.slice(1)} failed on commit ${commit} of ${where}:`, ...links(failed.map((t) => t.f)));
  }
  const reviews = told.filter((t) => !t.k).map((t) => t.f);
  if (reviews.length) {
    parts.push(`${reviews.length === 1 ? "a review asks" : `${reviews.length} reviews ask`} for changes`);
    tell.push(`${reviews.length === 1 ? "A review of" : `${reviews.length} reviews of`} ${where} ask${reviews.length === 1 ? "s" : ""} for changes:`, ...links(reviews));
  }
  if (more) {
    parts.push(`${more} more not acted on`);
    tell.push(`${more} more failure${more === 1 ? " stands" : "s stand"} on ${where} and ${more === 1 ? "is" : "are"} not listed here: this gate has acted on as many reports as it keeps track of, and acts on no more of them.`);
  }

  const used = told.map((t) => t.f);
  return {
    summary: `${where}: ${parts.join("; ")}`,
    feedback: [
      "The forge refused this work at the gate.",
      ...tell,
      "Nothing the forge's users or its checks wrote is repeated here. Read it yourself before you change anything: the failing checks' logs (`gh pr checks`, `gh run view --log-failed`) and the review's comments (`gh pr view --comments`, `gh api repos/<owner>/<repo>/pulls/<n>/comments`). Fix the cause on this branch and push; a check that failed for no reason in the work is to be said so in your report, not worked around.",
    ].join("\n"),
    evidence: used.map((f) => ({ kind: "report" as const, ref: f.source.uri, summary: `${f.fact}${f.attributes?.["headSha"] ? ` at ${f.attributes["headSha"].slice(0, 12)}` : ""}, seen in ${f.source.ref.id}` })),
    facts: used.map((f) => f.source.ref.id),
  };
}

/** More links than this in what an agent is told are counted, not listed. The ledger's evidence has every one. */
const MOST_LINKS = 20;

/** Where to read each of these, one link to a line, each link once. */
function links(facts: readonly Fact[]): string[] {
  const all = [...new Set(facts.map((f) => `  ${f.source.uri}`))];
  return all.length > MOST_LINKS ? [...all.slice(0, MOST_LINKS), `  and ${all.length - MOST_LINKS} more, listed on the pull request`] : all;
}

/** A subject as a person would say it: `acme/widgets#7`, or the branch. */
function whereOf(subject: string): string {
  const pull = /^github\/(.+)\/pull\/(\d+)$/.exec(subject);
  if (pull) return `https://github.com/${pull[1]}/pull/${pull[2]}`;
  const branch = /^github\/([^/]+\/[^/]+)\/branch\/(.+)$/.exec(subject);
  return branch ? `branch ${branch[2]} of ${branch[1]}` : subject;
}

export class PrMergedObserver implements AcceptanceObserver {
  readonly id = "pr-merged";

  constructor(
    private readonly source: FactSource,
    private readonly config: PrMergedConfig = {},
  ) {}

  async check(acceptance: AcceptanceSpec): Promise<{ satisfied: boolean; evidence: Artifact[]; refused?: GateRefusal }> {
    const subject = subjectOf(acceptance.candidate, this.config.repo);
    if (!subject) {
      throw new Error(
        `pr-merged: cannot tell which pull request "${acceptance.candidate}" is; the candidate must be a GitHub pull request URL, or a branch name with \`observers.pr-merged.repo\` set`,
      );
    }
    const wanted = acceptance.verdicts.length ? acceptance.verdicts : ["merged"];
    const byName = subject.includes("/branch/");
    const since = byName && acceptance.notBefore ? Date.parse(acceptance.notBefore) : NaN;
    const facts = (await this.source.facts(subject)).filter((r) => Number.isNaN(since) || Date.parse(r.at) >= since);
    const about = async (): Promise<LedgerEventRecord[]> => {
      // The check runs and statuses of the head commit, asked for by the commit: a check run of a pull request from a fork and
      // every commit status name no pull request. A commit is its own name, so nothing older can be taken for it.
      const head = acceptance.head ?? headOf(facts);
      const repo = /^github\/([^/]+\/[^/]+)\/(?:pull|branch)\//.exec(subject)?.[1];
      if (!(acceptance.failedOn?.checks || acceptance.failedOn?.statuses) || !head || !repo) return facts;
      return inOrder([...facts, ...(await this.source.facts(`github/${repo}/commit/${head}`))]);
    };
    // The newest one that counts: a pull request closed, reopened and then merged has both facts.
    const hit = [...facts].reverse().find((r) => r.event.kind === "fact-observed" && wanted.includes(r.event.fact));
    if (!hit || hit.event.kind !== "fact-observed") {
      const refused = acceptance.failedOn
        ? refusalOf(await about(), acceptance.failedOn, { ...(acceptance.head ? { head: acceptance.head } : {}), ...(acceptance.actedOn ? { actedOn: acceptance.actedOn } : {}), ...(acceptance.room !== undefined ? { room: acceptance.room } : {}), where: whereOf(subject) })
        : null;
      return { satisfied: false, evidence: [], ...(refused ? { refused } : {}) };
    }
    const a = hit.event.attributes ?? {};
    const where = a["repo"] && a["number"] ? `${a["repo"]}#${a["number"]}` : hit.event.subject.id;
    const detail = [a["mergeCommit"] ? `as ${a["mergeCommit"].slice(0, 12)}` : "", a["headSha"] ? `head ${a["headSha"].slice(0, 12)}` : ""].filter(Boolean).join(", ");
    return {
      satisfied: true,
      evidence: [
        {
          kind: "report",
          ref: hit.event.source.uri,
          summary: `${where} ${hit.event.fact}${detail ? ` (${detail})` : ""}, seen ${hit.at} in ${hit.event.source.ref.id}`,
        },
      ],
    };
  }
}
