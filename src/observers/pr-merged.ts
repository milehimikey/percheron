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

/** A check's name as the ledger service keeps it: hashed, because the name is worded by whoever wrote the workflow. */
export const checkId = (name: string): string => createHash("sha256").update(name, "utf8").digest("hex");

/**
 * Does what the forge has reported refuse the work, under the gate's
 * `failedOn`? `facts` are everything recorded about the pull request, oldest
 * first.
 *
 * Checks. Only checks of the head commit count: `head` when the controller
 * knows it, else the commit the newest fact is about (the service files a
 * check under a pull request only while that commit is its head). A check
 * that was run again stands as its newest run says. With a list of names,
 * nothing is decided until every named check has reported on the head
 * commit, so that one round answers every failure; then any that failed
 * refuses. With `all` there is no knowing when the last check has reported,
 * so the first that failed refuses.
 *
 * Reviews. A request for changes stands until its reviewer approves or the
 * review is dismissed, whatever has been pushed since.
 *
 * A fact refuses once: those in `actedOn` are left out, so a node sent back
 * and parked again is not sent back by what it was already told. A refusal
 * names every failure that stands, old ones too, as long as one is new.
 */
export function refusalOf(facts: readonly LedgerEventRecord[], failedOn: GateFailedOn, opts: { head?: string; actedOn?: readonly string[]; where?: string } = {}): GateRefusal | null {
  const seen = facts.flatMap((r) => (r.event.kind === "fact-observed" ? [r.event] : []));
  const acted = new Set(opts.actedOn ?? []);
  const fresh = (f: Fact) => !acted.has(f.source.ref.id);
  const where = opts.where ?? "the pull request";
  const parts: string[] = [];
  const tell: string[] = [];
  const used: Fact[] = [];

  if (failedOn.checks) {
    const checks = seen.filter((f) => CHECK_FACTS.includes(f.fact) && f.attributes?.["headSha"]);
    const head = opts.head ?? [...seen].reverse().find((f) => [...CHECK_FACTS, ...REVIEW_FACTS].includes(f.fact) && f.attributes?.["headSha"])?.attributes?.["headSha"];
    const standing = new Map<string, Fact>(); // per check, its newest run on the head commit
    for (const f of checks) if (f.attributes!["headSha"] === head) standing.set(f.attributes!["checkSha256"] ?? `run/${f.attributes!["runId"] ?? f.source.ref.id}`, f);
    let failed: Fact[] = [];
    let names: string[] = [];
    if (failedOn.checks === "all") {
      failed = [...standing.values()].filter((f) => f.fact === "checks-failed");
    } else {
      const named = failedOn.checks.map((name) => ({ name, fact: standing.get(checkId(name)) }));
      if (named.every((n) => n.fact)) {
        const bad = named.filter((n) => n.fact!.fact === "checks-failed");
        failed = bad.map((n) => n.fact!);
        names = bad.map((n) => n.name);
      }
    }
    if (failed.some(fresh)) {
      const commit = (head ?? "").slice(0, 12);
      // The names are the spec's own words; a check no spec named is counted and linked, never named.
      const what = names.length ? names.join(", ") : `${failed.length} check${failed.length === 1 ? "" : "s"}`;
      parts.push(`${what} failed on ${commit}`);
      tell.push(
        `${names.length ? `The check${names.length === 1 ? "" : "s"} ${names.map((n) => `\`${n}\``).join(", ")}` : `${failed.length} check${failed.length === 1 ? "" : "s"}`} failed on commit ${commit} of ${where}:`,
        ...failed.map((f) => `  ${f.source.uri}`),
      );
      used.push(...failed);
    }
  }

  if (failedOn.reviews === "changes-requested") {
    const asked = new Map<string, Fact>(); // per reviewer, the request that stands
    for (const f of seen) {
      if (!REVIEW_FACTS.includes(f.fact)) continue;
      const who = f.attributes?.["reviewer"] ?? `review/${f.attributes?.["reviewId"] ?? f.source.ref.id}`;
      if (f.fact === "changes-requested") asked.set(who, f);
      else if (f.fact === "approved") asked.delete(who);
      else for (const [k, a] of asked) if (a.attributes?.["reviewId"] && a.attributes["reviewId"] === f.attributes?.["reviewId"]) asked.delete(k);
    }
    const stands = [...asked.values()];
    if (stands.some(fresh)) {
      parts.push(`${stands.length === 1 ? "a review asks" : `${stands.length} reviews ask`} for changes`);
      tell.push(`${stands.length === 1 ? "A review of" : `${stands.length} reviews of`} ${where} ask${stands.length === 1 ? "s" : ""} for changes:`, ...stands.map((f) => `  ${f.source.uri}`));
      used.push(...stands);
    }
  }

  if (!used.length) return null;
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
    // The newest one that counts: a pull request closed, reopened and then merged has both facts.
    const hit = [...facts].reverse().find((r) => r.event.kind === "fact-observed" && wanted.includes(r.event.fact));
    if (!hit || hit.event.kind !== "fact-observed") {
      const refused = acceptance.failedOn
        ? refusalOf(facts, acceptance.failedOn, { ...(acceptance.head ? { head: acceptance.head } : {}), ...(acceptance.actedOn ? { actedOn: acceptance.actedOn } : {}), where: whereOf(subject) })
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
