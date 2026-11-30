/**
 * GitMergedObserver — the simplest real AcceptanceObserver: the gate's
 * candidate is a branch name, and the observed fact is "that branch's tip is
 * an ancestor of the base" (i.e. it was merged). Locally that is a human
 * running `git merge`; on a forge the sibling gh-pr-merged observer would ask
 * the API — same contract, same wake semantics.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { AcceptanceObserver, AcceptanceSpec } from "../contracts/ledger.js";
import type { Artifact } from "../contracts/core.js";

const execFileAsync = promisify(execFile);

export class GitMergedObserver implements AcceptanceObserver {
  readonly id = "git-merged";

  constructor(
    private readonly repoRoot: string,
    private readonly base = "main",
  ) {}

  async check(
    acceptance: AcceptanceSpec,
  ): Promise<{ satisfied: boolean; evidence: Artifact[] }> {
    // The node's own base when it names one: work cut from `master` or a feature branch is merged there, not into `main`.
    const base = acceptance.base ?? this.base;
    try {
      // A merge on the forge reaches this checkout only by a fetch. The local
      // base is tried first; if it has not been pulled, the fetched one counts.
      await execFileAsync("git", ["merge-base", "--is-ancestor", acceptance.candidate, base], { cwd: this.repoRoot }).catch(async () => {
        const name = base.replace(/^origin\//, "");
        await execFileAsync("git", ["fetch", "--quiet", "origin", name], { cwd: this.repoRoot, timeout: 30_000 });
        await execFileAsync("git", ["merge-base", "--is-ancestor", acceptance.candidate, `origin/${name}`], { cwd: this.repoRoot });
      });
      const { stdout } = await execFileAsync(
        "git",
        ["rev-parse", acceptance.candidate],
        { cwd: this.repoRoot },
      );
      const evidence: Artifact[] = [
        {
          kind: "report",
          ref: `git:${acceptance.candidate}@${stdout.trim()}`,
          summary: `branch ${acceptance.candidate} is an ancestor of ${base}`,
        },
      ];
      return { satisfied: true, evidence };
    } catch {
      return { satisfied: false, evidence: [] };
    }
  }
}
