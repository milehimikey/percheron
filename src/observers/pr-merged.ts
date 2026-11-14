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
 */

import type { AcceptanceObserver, AcceptanceSpec, FactSource } from "../contracts/ledger.js";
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

export class PrMergedObserver implements AcceptanceObserver {
  readonly id = "pr-merged";

  constructor(
    private readonly source: FactSource,
    private readonly config: PrMergedConfig = {},
  ) {}

  async check(acceptance: AcceptanceSpec): Promise<{ satisfied: boolean; evidence: Artifact[] }> {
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
    if (!hit || hit.event.kind !== "fact-observed") return { satisfied: false, evidence: [] };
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
