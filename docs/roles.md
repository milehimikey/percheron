# Roles

A role is a name in the spec bound to an adapter and a model. What the role actually does
is written in its contract, a Markdown file the agent is told to read first. percheron
ships three contracts under `roles/`. This page explains what each does, what every agent
is told regardless of role, and how to write a contract of your own.

## What every agent receives

The adapter builds one prompt per task. It is short on purpose. The agent is told:

- its role name and the node key, plus the node title if the provider gave one;
- the path of its role contract, to read first and follow exactly;
- the documents to read next, in order: the engagement's goal spec and briefing if the spec
  names them, then whatever the provider supplies, for em the slice document and the
  project's constitution;
- a few named facts, such as `branch`, `base`, `tracking`, and after a failed round
  `lastValidateFailure`, the verdict on the previous attempt. A read-only task also gets
  `baseRevision`, the commit its branch left its base at: what the node changed is
  `git diff <baseRevision>...HEAD`, whatever the base branch is. A step that reports
  findings gets `priorFindings` on its second and later passes: what that same step
  reported last time, and nobody else's. It has to say of each whether it still holds;
- whether it is read-only, or that writes outside the current directory are denied and
  swept;
- the artifacts it must write and where, one file per declared kind;
- that its final message must be exactly one JSON object: `{"exit": ..., "summary": ...}`.

The exit is the only thing the controller routes on. A missing artifact demotes `done` to
`failed`. Everything else the agent knows comes from the files it reads, which is the
point: the contract and the project's own documents carry the rules, not the prompt.

## implementer

Builds exactly one node in its git worktree. The contract tells it to read the node's spec
as read-only truth, follow the project's rules, and study two or three implemented
neighbours before writing anything. Every invariant and scenario in the spec gets a test
that cites it. Where the spec names a part outside the node's main folder, such as a button
on a shared screen, that part is the node's to build too. It commits its own files by path,
never with `git add -A`, and never merges, pushes or rebases. It does not run the project's verification suite: the harness does, as
the verdict, after it exits. If the spec contradicts the project's rules it stops and exits
`blocked` with the question in its continuation note.

It writes two artifacts. `evidenceMap.md` is a table from invariant id to the test that
covers it, followed by the files it created. `continuationNote.md` is one paragraph: what
was built, what is open, what whoever resumes must know.

Exits: `done`, `blocked`, `failed`.

## reviewer

Reads the node's spec, the project's rules, and the diff against the node's base. Checks
five things: spec fidelity; that nothing the spec says the node provides was left out,
including a part it names outside the node's main folder (passing tests prove what was
built, not that everything was); slice isolation; conformance to the project's rules; and
test honesty, meaning each cited test really exercises the invariant it claims. It makes
no edits. Every finding must cite a line of the spec or a rule of the project, or it is
dropped. `NO FINDINGS` is a valid and expected outcome.

It writes `findings.md`: one line per finding with a severity of `blocker`, `major`,
`minor` or `model-gap` and its citation, or `NO FINDINGS` followed by what was checked. A
`model-gap` is code that does more or less than the spec where the reader judges the code
right: an input the spec never names rejected as bad, a value the spec leaves open fixed in
code. It never fails the node. It exists so the human at the gate sees that the spec owes a
delta when the code merges, instead of an audit finding it later.

When the spec declares `findings.classes`, a finding also names one of those classes, in
brackets after the severity. The controller reads the file at exit and puts each finding's
structure on the ledger, which is what `percheron findings` counts. A finding with no
class, an undeclared class or no citation is dropped there and named as dropped. That rule
used to be a sentence in this contract; it is now something the controller does.

Each finding names both ends: the code line and the spec line or rule it is held against.
Two more kinds of line can open the file. A `note-conflict` says that a person's reopen
note and the node's own spec disagree, quoting both; the note still wins for the node, but
no longer in silence, and the exit summary says so. With `priorFindings`, each earlier
finding is answered first: resolved, with the line that shows it, or raised again. That is
what keeps two passes over unchanged work from giving two verdicts.

Exits: `done` when there is nothing above `minor` (model-gap counts as nothing above),
`failed` when a blocker or major stands.

## critic

The same checks as the reviewer, with one difference that is the whole reason it exists:
independence. It runs in fresh context, on a different model from the implementer, and is
told not to look for or read any other review. If other review material reaches it anyway
it says so and ignores it. A finding the reviewer did not make is exactly the signal the
harness wants.

The critic also makes one check the reviewer does not: sibling comparison. It reads the
nearest implemented node of the same shape and asks what that node defends against that
this one does not, such as a set of dropped ids that keeps a redelivered event from bringing
an entry back. The reviewer reads neighbours for idiom; the critic reads them for guards. The
check was added after the toolshed conformance audit found exactly that gap in a node whose
critic had verified replays as safe by reading one map and not the other.

In the first benchmark, every findings loop was triggered by the critic. The reviewer read
the same code and passed it every time. See the benchmark page for the details.

## Roles for shaping an event model

Three more contracts ship for the work that comes before implementation. Each is used by
its own engagement, and each later engagement lists the earlier ones under `upstream`.

| Role | Contract | What it does | Artifacts |
|---|---|---|---|
| modeler | `roles/modeler.md` | Extends the model from a person's direction and records the choices it made. | `report`, `decision` |
| shaper | `roles/shaper.md` | Turns one slice's stub into a doc a developer could implement from, or revises a finished doc for a model change. Records its choices. | `report`, `decision` |
| verifier | `roles/verifier.md` | Read-only. Checks one slice doc against the decisions a person has ruled on: the doc must say the choice that stands. | `findings`, `report` |

`examples/em-shaping/` holds the check scripts these stages use:

- `check-model.sh` compares the model in the workspace with its base. A base with no model
  is a first model: every slice is new. With the model in its own directory, anything
  changed outside that directory fails the check.
- `check-shape.sh` checks one shaped slice doc, and fails it on anything `em validate`
  warns about for that slice. Pass it `{node.base}` as the base.
- Both compare with the commit the branch left its base at (`git merge-base`), also when
  they are given a branch name: what was committed to the base afterwards is not the
  node's change.
- `gather-branches.sh <target> <prefix> [base]` merges every local branch with that prefix
  into one branch, one merge each, and names any that conflict. Run it in the main
  checkout once a wave of `shape/*` nodes is done, instead of merging each by hand.
- `review-slices.sh` runs `em slice review` for a list of slices and commits the result.
- `ratify-slices.sh` runs `em slice ratify` in the name given at a sign-off gate, and
  commits. Call it with `{node.signedBy}` after a `sign-off` step.

Recording a review or a ratification needs no agent. Both scripts run as check steps.

## Role for infrastructure

`roles/stack-writer.md` writes one Terraform stack and a smoke test for it, and records the
choices it made: sizes, address ranges, what can reach what, what a role may do. It is
given no shell. Bind its adapter with `writeTools: [Read, Write, Edit, Grep, Glob]`, so the
agent cannot run Terraform or the cloud CLI and never holds a cloud credential.

`examples/infra-terraform/` holds the scripts the pipeline runs around it, in order:

| Script | Runs as | What it does |
|---|---|---|
| `static.sh` | no credentials | Format, validate, lint, check the stack touches only its own directory, commit. |
| `plan.sh` | read-only role | Plan, keep the binary plan on the machine, write its text and hash for the pull request. |
| `scan.py` | none | Fail if the plan destroys or replaces anything. |
| `policy.py` | none | The project's own rules, the ones no scanner knows: nothing open to the internet but the web ports, no IAM users or long-lived keys, no `force_destroy` buckets, the project tag on everything. |
| `checkov.sh` | none | Checkov over the plan. A `.checkov.yaml` at the repository root lists the checks the project skips, each with its reason. A person edits that file, not the agent. |
| `cost.py` | read-only role | Fixed monthly cost of the stack, added to the stacks already merged, against a ceiling. An unknown resource type fails. |
| `publish.sh` | git and `gh` | Commit the plan record, push, open the pull request. |
| `apply.sh` | write role | Apply the saved plan, only if its hash is the one merged to `origin/main`. |
| `smoke.sh` | read-only role | Run the stack's own `smoke.sh`. |

The scripts assume two roles, `percheron-plan` and `percheron-apply`, and a state bucket.
A `bootstrap` stack creates all three and is the one stack that runs as the operator the
first time. Checkov must be installed on the machine that runs the controller
(`uv tool install checkov`); the step fails if it is missing.

The scripts fail in two ways. Exit 1 means the stack is wrong, and the writer is sent back
with the output. Exit 78 means the pipeline or the machine is wrong: no credentials or an
expired session, no region, a role that does not exist or cannot be assumed, Terraform or
Checkov not installed, no plan to scan, a price lookup that did not answer, a resource type
`cost.py` has no entry for. Put `escalateOn: [78]` on the `static` and `plan` steps so
those escalate at once; after fixing the cause, `percheron retry <spec> <node>` runs the
step again without a new agent task. A Checkov finding is exit 1, because the script cannot
tell a stack that should change from a check that does not fit the project. The writer
can: its contract tells it to exit `blocked` and name the check, and the spec routes
`blocked` to `escalate`.

`scan.py` fails any plan that removes something. To let one through, the person starting
the controller names the stack for that run: `PERCHERON_ALLOW_DESTROY=vm percheron run ...`.
The removal still goes to a pull request.

## A check for test honesty

Whether a test really exercises what it cites is the reviewer's and the critic's judgment.
`examples/mutation/probe.sh` asks the same question of the code itself: it changes the
production code the node wrote, a little at a time, and sees whether a test fails. It uses
[PIT](https://pitest.org), applied through a Gradle init script, so the project's own build
files are not touched.

```yaml
- id: probe
  kind: check
  run:
    - ["sh", "percheron/mutation/probe.sh", "{node.base}"]
  escalateOn: [78]
  on: { done: review, failed: implement }
```

Put it after the step that runs the tests, because PIT needs a green suite. It mutates the
packages the node changed since its base, runs the tests in those packages, counts only
the mutants in the files the node changed, and prints what it found:

```
SURVIVED src/main/kotlin/com/shed/notice/NoticeState.kt:28 in exists: replaced boolean return with true for ...
UNCOVERED src/main/kotlin/com/shed/notice/NoticeGateway.kt: no test that was run reaches line(s) 49, 50, 62
MEASURE mutants 38
MEASURE killed 29
MEASURE survived 5
MEASURE uncovered 3
MEASURE timed-out 1
MEASURE strength 85.3
```

`strength` is the share of mutants a test ran that a test caught. The controller records
the `MEASURE` lines, and `percheron report` shows them per node.

**It is advisory unless you say otherwise.** It exits 0 whatever survived. Set
`PIT_MIN_STRENGTH` to a percentage and it exits 1 below that, with the survivors as the
feedback the implementer is sent back with. Read some survivors before you set it. On the
one real slice it has been run against, five mutants survived: two were tests that did not
check what they ran (an invariant's false case, the text of a message), one changed nothing
a test could see, and two changed only what was logged or wired. A gate would have sent
the work back for all five, and no rewrite kills the third.

| Variable | What it does |
|---|---|
| `PIT_EXCLUDED_TESTS` | Test classes to leave out, as comma-separated globs such as `com.shed.*EndpointTest`. Leave out tests that start a container or a whole application. |
| `PIT_MIN_STRENGTH` | Fail the step below this percentage. Unset: never fail. |
| `PIT_JVM_ARGS` | Arguments for the JVMs the tests run in, when the project's test task sets system properties. |
| `PIT_SRC` | Production source roots. Default `src/main/kotlin src/main/java`. |
| `PIT_THREADS` | Default 2. |

Why leave the container tests out: PIT runs the covering tests once per mutant. A test that
starts an application made one slice take over four minutes where its plain tests took half
a minute, and every mutant only it covered came back as timed out, which says nothing
either way. Code that only such tests reach is then listed as `UNCOVERED`. That is
accurate about the tests that were run, and it is why `uncovered` is kept apart from
`survived`.

Exit 78 means the probe could not run: no Gradle, no report, a test that fails before any
mutation. With `escalateOn: [78]` that escalates and no agent is sent back for it. The
script needs `python3`, and the first run downloads PIT, so a sandbox needs the network or
a warmed Gradle cache. The versions it uses are pinned at the top of `pit.init.gradle`.

## Writing your own contract

A contract is a Markdown file. The agent reads it before anything else, so write it as
instructions to a careful colleague who has never seen the project. The shipped contracts
are a good template. Things that have proved to matter:

- **Say what to read, in order.** The spec first, the rules second, examples third.
- **Name the forbidden list.** Other nodes' code, shared infrastructure, the model, the
  ledgers. Agents follow explicit prohibitions well and infer them badly.
- **Make the artifacts concrete.** Give each one a format. A table with named columns beats
  "write up your evidence".
- **State the exit rule.** Which exit, under which condition. The controller routes on it.
- **Explain the session shape.** A headless task ends when its message ends. Nothing runs
  in the background, nothing waits for a reply, and a previous attempt may have left work
  in the worktree that should be checked, not discarded.
- **Tell it what the harness already guarantees** so it does not spend turns on it. The
  implementer does not run the test suite. The reviewer does not need to ask permission to
  be read-only.

Bind the new role under `roles`, point an agent step's `contract` at the file, and declare
the artifacts it produces from the closed registry.

## The judge

`roles/judge.md` is the contract for `judge` steps. The judge reads the slice doc, the
project rules, the rubric file or files named by the step, and the diff, and scores every
criterion in the rubric from 0 to 1 with the evidence each score rests on. It is read-only
and never runs the suite. Its one artifact is `verdict.md`, a single JSON object, which the
controller parses into a typed verdict and records. Nothing the judge writes routes the
node, and no reviewer or critic sees it: the verdict is for the human at the gate.

A rubric is a markdown table of criterion ids and one-sentence criteria. percheron ships
`rubrics/slice-doc-quality.md`; a spec may put its own under `rubrics/` beside it, and a
local file wins over a shipped one of the same name.

