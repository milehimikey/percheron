# Benchmark: percheron on a cloud machine, November 2026

Two runs on toolshed, the same project as the [October benchmark](benchmark-toolshed-2026-10.md),
with percheron moved off the laptop. The first repeated five slices October had already
built, so the two could be compared. The second built a feature nobody had built before.

## What changed since October

In October everything ran on one laptop: the controller, the agents in git worktrees, a
file ledger, and a person at the terminal clearing gates.

In November the controller ran on one AWS machine with no inbound access, reached only
through Systems Manager. Each node ran in its own Docker sandbox with a JDK. The ledger was
the ledger service on Axon Server. When a node passed validate, review and critique, the
sandbox adapter opened a pull request on GitHub. The owner merged it there, GitHub delivered
the merge to a webhook, the ledger service recorded it as a fact, and the gate cleared on
that fact. The controller held no forge credential for the check.

Roles were unchanged: a sonnet implementer, a sonnet reviewer and an opus critic.

## The cloud rerun

Five slices, the same five as October's rerun, from a work plan. Their finished versions
were kept off the base branch so agents could not read the answers.

| | October rerun (laptop) | November rerun (cloud) |
|---|---|---|
| Slices merged | 5 of 5 | 5 of 5 |
| Escalations | 0 | 8, across all five slices |
| Agent tasks | not recorded as one number | 110 |
| Agent spend | $10.65 | $37.88 |
| Spend per slice | $1.46 to $3.26 | $5.05 to $12.58 |
| Wall clock | 84 minutes | 3 hours 11 minutes for the first four, then two short sessions for the fifth |

The cloud run cost three and a half times as much for the same work. Almost none of that
was the cloud. Roughly 20 dollars went to two faults in the pipeline that the laptop had
hidden, and one slice the documents could not settle took $12.58 by itself.

Per step, from the graph. Spend per role was not recorded for this run.

| Step | Runs | Did not end done | Average wall time |
|---|---|---|---|
| implement | 42 | 0 | 42 s |
| review | 34 | 22 | 30 s |
| critique | 34 | 29 | 78 s |

### What the run showed

**A pipeline fault looks exactly like bad work.** One Gradle home was mounted into every
sandbox. Gradle's locks do not work across containers, so with three sandboxes running two
timed out on a lock, validate failed in a minute, and the implementer was sent back three
times with output it could do nothing about. Two slices escalated at `maxRounds`. Gradle
exits 1 for this like any build failure, so `escalateOn` did not help. It never showed at
one node at a time.

**The costly fault was a permission the laptop had been granting by accident.** A read-only
task was given `Read`, `Grep` and `Glob`, so in a sandbox the reviewer and the critic could
not write their own findings file. They exited `blocked`, the group read as failed, and the
implementer was sent back with nothing to fix, four times per slice. All five slices
escalated. On the laptop the owner's own Claude Code permissions had let the write through.
The agents said so plainly in their exit summaries and nothing read them. Most of the 22
and 29 in the table above are these.

**The merge gate works without a person at the machine.** Each merge on GitHub reached the
ledger as a fact and cleared its gate within seconds. A delivery that arrives while the
machine is off gets a 503 and has to be redelivered from GitHub by hand.

**A ruling has to reach the judges, not only the implementer.** The fifth slice,
`my-account`, escalated for a real reason. Its document did not say in which order three
checks run for a malformed id in a path. The critic failed the slice for one order, the
implementer fixed it, and the critic failed it for the other. The owner ruled. The ruling
was given as feedback when the node was reopened, which reached the implementer alone. The
critic then failed the slice for following the ruling, because no document it could read
said so. The slice passed once the order was written into the slice document and the
constitution. It took $12.58 of its $14 cap.

**The machine's size did not buy speed per check.** A full validate with four running at
once took about 28 minutes on 8 vCPU: no faster per check than one at a time on 2 vCPU.
Later rounds passed in seconds from Gradle's own caches when nothing had changed.

### What it changed in percheron

- A read-only task may write under its own artifacts directory, and may run the git
  commands that only look. The sandbox adapter checks afterwards that the repository is as
  it was.
- Each sandbox has its own Gradle home and reads dependencies from a shared read-only copy.
- A note given at `reopen` or at a refused gate reaches every role that works on or judges
  the node. `reopen` can bring a changed base into the node's branch, and takes a node that
  is under way.
- A no-progress guard: a node sent back twice along the same edge with nothing changed, or
  with the same failure after a change that touched nothing the failure names, escalates
  instead of using up its rounds.
- `percheron selftest`: a trivial node through every step kind a spec uses, on that spec's
  own adapters and roles, before real work in a new environment.
- A person's ruling can become a standing rule that later engagements are handed.
- A node put back by `retry` takes a place under `maxConcurrent`.

## The maintenance build

A new storyline, tool maintenance tracking: three new slices and four existing slices
revised. Seven nodes from the em provider, each with its slice document, on a feature branch
as the base. The self-test ran first: three nodes through every step, 47 cents.

| | |
|---|---|
| Slices merged | 7 of 7 |
| Agent tasks | 57 |
| Agent spend | $22.77, between $1.46 and $6.01 per node, $3.25 per slice |
| Check runs | 21: 14 passed, 7 failed |
| Escalations | 7, in three groups, each settled by one action from the owner |
| Checks that failed the same way twice on one node | 0 |
| Sessions | 20:07 to 21:20 UTC, then 02:03 to 06:36 UTC, both with waits for the owner |

| Role | Runs | Did not end done | Spend | Average wall time |
|---|---|---|---|---|
| implementer (sonnet) | 29 | 7 | $8.46 | 61 s |
| reviewer (sonnet) | 14 | 1 | $3.66 | 40 s |
| critic (opus) | 14 | 6 | $10.65 | 89 s |

The two slices that were new and touched nothing shared, Schedule and Complete Tool
Maintenance, went through in one round each: three agent runs and one check, $1.46 and
$2.18.

### What the run showed

**None of the seven escalations was a pipeline fault.** After the rerun's fixes, every stop
was something a person had to decide or repair.

- Three revised slices escalated at their first implement step. Their ratified documents
  mixed the maintenance change with parts of an earlier redesign that 22 other slices still
  held as drafts. Building the document as written would have broken 143 calls in other
  slices' tests. The implementers declined to pick a side. On one slice an implementer did
  pick, and the critic caught it. The owner ruled: maintenance only, the redesign deferred
  to each document's next version. The documents were changed and merged, and the nodes
  reopened on the new base.
- The same three escalated again half an hour after they were reopened, for a defect in
  the base: the two new
  slices, each correct alone, had both defined a state class with the same name. One fix to
  the base, and the nodes were reopened.
- The last slice escalated once: its critic failed it and the implementer then exited
  `blocked`. The owner ruled on a processor test it shares with another slice, and it
  passed on its third round after that.

**Two slices that each pass can still break the branch they merge into.** Validate runs
per node, against the base as the node found it. The duplicate class name appeared only
when both pull requests were merged. Nothing in the pipeline checks the base after a merge.

**The critic is still where the findings come from.** Six of 14 critic verdicts were not
done. One of 14 reviewer verdicts was. That is the same shape as October.

**A feature-branch base found what `main` had hidden.** A sandbox's clone has a local
branch only for the repository's default branch, so three git reads in the controller
failed for any other base, two of them silently. The role contracts told reviewers to diff
against `main`, which on a feature branch includes commits the node did not make. Both
critics noticed and used the node's base on their own judgment. Both are fixed.

**The graph holds the chain for work it was told about.** Every node has its slice document
as a `Spec`, with the version it was planned against, and its pull request. Five of seven
nodes have the code they touched recorded by name, between 7 and 107 declarations each. The
other two finished before the feature-branch fix and have none. No decision is recorded in this engagement:
its pipeline has no decision step, and the owner's rulings went in as reopen notes.

### What it changed in percheron

- The em provider finds slice documents in a model split by storyline, does not skip a
  slice that has a shipped version and a newer ratified one waiting, and takes a base.
- A base the workspace knows only as `origin/<base>` is read under that name.
- A read-only role is told the commit its node's branch left its base at, and the reviewer,
  critic and judge contracts diff against it.
- `selftest` takes a relative spec path.

## What it did not show

Every run here was watched from a laptop, start to finish. A run with nobody watching has
not been done. Two controllers on one engagement have not been tried. A decision step has
not run in a real engagement, so the part of the graph that links a decision to the
document it is about holds nothing real yet. It is still one project, one language and one
model vendor. Twelve nodes across two runs is not hundreds.
