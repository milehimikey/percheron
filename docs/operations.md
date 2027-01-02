# Operations

This page is for the person running the controller. It covers reading what percheron
writes, the knobs that bound a run, what the different ways a node can stop mean, and the
problems people hit.

## How a command line is read

Every `percheron` command refuses a command line it cannot read, with exit 2 and a message
naming the flag, before it does anything: a flag the command does not have, a flag that
takes a value and has none (it is the last word, or the next word is another flag), a flag
that takes one value given twice, a value given to a switch (`--json=true`), a number that
is not one, two flags that do not go together (`run --once --plan`, `cases --json --paths`),
a node named twice on `accept` or `reopen`, and a word too many. Nothing is written to the
ledger and no agent starts. `percheron` with no command lists what each command accepts.

A value is written `--flag value` or `--flag=value`. After a flag that takes a value, the
next word is that value unless it looks like a flag, which is one or two dashes and then a
letter: `--feedback "- add tests"` and `--reason "-1 was wrong"` are read as written, and
`--reason --done` is a reason left out. A value that does look like a flag takes the
equals sign: `--reason="--done was wrong"`. A word that begins with a dash the keyboard
does not have (an en dash, an em dash, a minus sign, as a word processor writes `--all`) is
refused as a flag typed with the wrong dash.

## Reading the log

Every line is `[percheron HH:MM:SS] <node>: <event>`. The events you will see, in the order
a node usually meets them:

| Line | Meaning |
|---|---|
| `dispatched <step> (<role>) round N` | A task was created on the adapter |
| `<step> exited <exit> (N artifact(s))` | The agent's final message was collected |
| `check <step> started (N command(s))` | A check began in the worktree; the tick did not wait |
| `check <step> PASS` or `FAIL` | All commands exited 0, or one did not |
| `check <step> failed on N failing test(s) outside this node's diff: ...; re-running (1/1)` | The step has `retryUnrelated` and the named failures are another slice's; the command runs again before any round is spent |
| `dispatched <judge> (<role>, rubrics <ids>) round N` | A judge task was created; read-only, scoring the rubric |
| `judged <judge>: <rubric>: K/N criteria met, mean M` | The typed verdict was recorded; `no verdict` means the task failed or wrote nothing usable. Either way the node moves on |
| `parked at <gate>: <summary>` | The node is waiting on a human |
| `gate <gate> cleared by observed fact` | The observer saw the fact the gate waited for; the evidence is in the `gate-cleared` event |
| `gate <gate> REJECTED by human: <reason>` | `percheron reject` was run |
| `gate <gate> refused by observed fact: <what>` | The gate sets `failedOn`, and the forge reported checks that failed or a review that asks for changes. The gate's `failed` route is taken |
| `waiting: <nodes> parked at a gate the forge can refuse; ...` | The run is staying up for a gate with `failedOn`. See "A gate the forge can refuse" |
| `could not send the <kind> notice: <why>` | The spec sets `notify` and the webhook failed. The stop is on the ledger; nobody was told. It is not sent again |
| `notify: <VAR> is not set, ...` | The spec sets `notify` and the variable that holds the webhook's URL is empty in this process |
| `DONE` | The node routed to `node-done` |
| `ESCALATED: <why>` | The node is terminal until a human reopens or retries it |
| `ESCALATED: check <step>: <command> exited N, which this step reads as not the work's to fix: ...` | The command exited with one of the step's `escalateOn` codes. No agent was sent back. Fix the cause, then `percheron retry` |
| `REOPENED by human: <reason>` | `percheron reopen` was run |
| `RETRY of <step> by human: <reason>` | `percheron retry` was run |
| `stopping: <node> waits behind <node> (escalated); ...` | Every node not yet started depends on an escalated or parked one, so the controller exited instead of polling. Act on the nodes named, then `run` again |
| `not ready (<codes>)` | The provider says the node cannot start yet |
| `preflight BLOCKING [<code>] <detail>` | The run refused to start |

Lines without a node prefix are about the run: the graph size, spec warnings, and the
settle summary at the end.

## Reading the ledger

`.percheron/ledger-<name>.json` has two parts.

`nodes` is a map from node key to pipeline state: the current step, `round` and the
per-edge `rounds`, `hops`, `generation`, `spend`, the active task or parallel group tasks,
`parked` with the gate and the time, `refs` such as the branch and the last recorded
failure, and `terminal` once the node is done or escalated. `lifetimeHops` accumulates
hops from earlier generations after a reopen.

`events` is append-only, one record per thing that happened, each with an ISO timestamp.
Kinds: `dispatched`, `exited`, `check`, `gate-parked`, `gate-cleared`, `gate-rejected`,
`guard-exceeded`, `escalated`, `reopened`, `pr-opened`, `graph-derived`, `configured`,
`flaked`. A
`check` event carries a one-line detail per command with its exit code and duration, plus
the first line of the failure excerpt and the path of the full output when a check failed.

The events say enough to follow a run without the node's state beside them:

- `dispatched` names the run (`<engagement>/<node>/<step>/[g<generation>]r<round>`), the
  role and model it ran as, and its round and generation.
- `exited` names the task and run it ends, what that one task spent, the sentence the
  agent closed with, and the commit it left when the adapter knows it. When the controller
  changed the exit (a declared artifact was missing, a limit was hit), `reported` keeps
  what the adapter said.
- `graph-derived` is the work graph as the provider gave it: each node with its title,
  what it depends on, and the design documents it carries out with the hash of each one's
  content (the em provider gives a slice's document). A document that changes makes a new
  `graph-derived` event, so the record shows which version each piece of work was for. `configured` is what the run was started with: steps, each role's
  adapter and model, guards, budgets. Both are written when a run starts and only when
  they differ from the last one recorded, so the log shows each change to the plan or the
  settings and nothing for a run that changed neither.
- `pr-opened` is the pull request the adapter opened at a gate.
- `reopened` says who: `human/<name>` (`--by <name>` on `reopen` and `retry`, `operator`
  without it) or `controller/<id>` when the controller sent the node back itself.

`percheron status --json` prints both parts together with the settle summary, which is
usually easier than opening the file.

## Reading the evidence

Under `.percheron/evidence/<key>/`, one directory per agent task, named by role and the
first eight characters of the task id. The implementer leaves `evidenceMap.md`, a table
from invariant or scenario id to the test that covers it, and `continuationNote.md`, a
paragraph for whoever picks the work up. The reviewer and critic each leave `findings.md`,
one line per finding with a severity and a citation, or the single line `NO FINDINGS`
followed by what was checked.

`checks/` holds the full output of every failing check, named by step, generation and
round, with the command and exit code at the top. The log and the retry's feedback carry
only an excerpt. When a check's output names a `build/test-results` directory, or gradle's
HTML report path, the excerpt begins with one `FAILED <class>.<test>: <message>` line per
failing test read from the JUnit XML, even when the runner itself printed nothing but
"12 tests completed, 1 failed".

### What an agent was given

`checks/case-<step>-g<generation>r<round>.json` is written at every agent dispatch, before
the task starts. It is the dispatch as the agent met it:

| Field | What it holds |
|---|---|
| `contract` | The role contract's path, the SHA-256 of its content, and the content itself |
| `context.briefs` | Each brief's path and the SHA-256 of its content at that moment. `null` when it could not be read |
| `context.facts` | The facts handed over, with the feedback of earlier rounds among them |
| `role`, `model`, `readOnly`, `produces`, `limits` | The task as it was asked for |
| `inputs` | The decisions handed over, by id and version |
| `workspace.head` | The commit the workspace stood at |
| `workspace.location` | Where the node's workspace was, as the adapter names it (a path, for a worktree). A replay reads it to keep that path from its own agent. Absent in a case written before it was recorded |
| `workspace.patch` | Uncommitted changes to tracked files, as `git diff HEAD --binary`. Past 1 MB it is left out and `patchBytes` says how large it was |
| `workspace.untracked` | Untracked files, by name. Their content is not kept |

The `dispatched` event names the file and its SHA-256 in `case`, so a case changed
afterwards is seen to have been. Use it to answer "what did the agent actually read?":
whether a brief changed between two rounds, which feedback a retry carried, what the
contract said that day.

A case is a record and nothing reads it to decide anything. If it cannot be written, the
log says `could not file the case for <step>` and the task is dispatched without one. A
case holds whatever the facts hold, so treat the evidence directory as you treat the
ledger.

### Running a dispatch again

`percheron cases <spec>` lists the dispatches on record, each with its case file.
`--escalated` keeps those of nodes that escalated afterwards, `--node <key>` those of one
node, and `--paths` prints the files alone, one per line.

`percheron replay <spec> <case.json>... [--contract <file>] [--model <model>] [--keep]`
runs a recorded dispatch again. Use it to try a changed role contract, or another model, on
work that went wrong before, ahead of an engagement that would find out the expensive way:

```
percheron replay engagement.yaml $(percheron cases engagement.yaml --escalated --paths) \
  --contract roles/implementer.md
```

For each case it:

1. cuts a workspace on its own branch, `replay/<node>-<stamp>`, at the commit the case
   stood at, and applies the uncommitted changes the case kept;
2. hands an agent the same task: the role, the facts, the briefs, the decisions and the
   limits of the case, with the contract as it read then (or the one `--contract` names)
   and the model of the case (or `--model`). One thing is changed on the way: where the
   recorded task names the node's branch or workspace, the agent is given the replay's
   (see below);
3. runs the check steps the pipeline runs on that step's work: it follows `on.done`
   through checks and through steps that change nothing (a read-only agent, a judge), and
   stops at the first gate or the next step that writes. An `irreversible` step is never
   run.

**Passed** means the agent exited `done` and every one of those checks passed. It does not
mean the agent did what the original did; the original's exit is not compared. A read-only
step, or one no check follows, has no verdict. The command exits 1 when any replay failed.

A replay is not part of the engagement. It writes nothing to the ledger, claims no node
and moves none; the node's own branch and workspace are not touched. It is a real agent
run and costs what one costs, with the case's limits as its ceiling. Cases are replayed
one after another.

What a replay could not put back is listed under `not as it was` and in the report's
`drift`: a brief whose content has changed since, untracked files (a case keeps their
names only), a patch too large to have been kept. Read a verdict with drift as a verdict on
something a little different.

The replayed agent is never told the node's branch or workspace. A case records the task
as the node's agent got it: the `branch` fact is the node's branch, and the feedback of an
earlier round can hold paths in the node's workspace. An agent told those could push to
the node's branch or write in its worktree. So before dispatch, in the title, in every
fact and in every brief path:

- the node's branch (the one the case stood on, and the one its `branch` fact names)
  becomes the replay's branch, wherever it stands as a name of its own. `impl/n1` inside
  `impl/n1-fix` or `docs/impl/n1.md` is another name and is left. When the node worked on
  its base branch, only the `branch` fact is changed: elsewhere that name means the base;
- the node's workspace path becomes the replay's. It is `workspace.location` in the case;
  a case written before that was recorded has none, and the directory beside the replay's
  workspace under the node's key is taken for it, which is where the local adapter keeps
  a node's worktree.

Each substitution is a line of `drift`, since it is a way the replayed agent did not meet
what the original met:

```
  not as it was: the fact `branch` named the node's branch impl/place-hold: the replayed agent is given the replay's own in its place (replay/place-hold-20270102101500)
```

So a case whose facts name the branch always has at least that one line. What a replay
does not rewrite is the text of files the agent reads. When the contract or a brief names
the node's branch or workspace in its text, `drift` says so (`the brief ... names the
node's branch ... in its text, which a replay does not rewrite`), and the agent can read
it there. The replay's workspace is a worktree of the same repository, so the node's
branch is still a ref the agent's git can see; what the replay takes away is every
instruction that names it.

The stamp is the second the command began in, and no two commands on one state directory
share one: a `replay` begun in a second another has taken waits for the next. A run is
named by it throughout (branch, workspace, task), and an adapter hands back the finished
task of a name it has seen, so a shared stamp would start no agent. The seconds taken are
kept as empty directories under `<stateDir>/replays/.stamps/`.

Each replay leaves `<stateDir>/replays/<node>-<step>-<stamp>/` with `report.json`, the
contract as recorded, the patch, and the full output of a failing check. The agent's own
artifacts land with the node's evidence, in a folder of their own. The workspace is removed
when the replay passed and kept when it did not (`--keep` keeps it either way). The
`replay/` branch stays in both cases, holding whatever the agent committed; delete it when
you have looked.

Checks are run once each: `retryUnrelated` is not applied, so a flaky test can fail a
replay.

A check step stops at its first failing command, and the check steps after it are not
run. Both are named, under `not run` and in the report's `notRun`, each line starting
with its step: a command of the failing step that never ran, with the command that
stopped it, and then each later step as a whole.

```
  ok     verify: em validate (2s)
  FAILED verify: ./gradlew test (148s)
  not run verify: `em coverage --strict` was not run: `./gradlew test` failed first
  not run lint: verify failed first
```

So a failing replay says of every command whether it passed, failed or was never tried;
a command that is not listed under any of the three is one the pipeline does not run on
that step's work.

### Comparing models on recorded work

Name more than one binding and replay measures them against each other on the same cases:

```
percheron replay engagement.yaml case-a.json case-b.json --model sonnet,opus --repeat 3
```

| Flag | Meaning |
|---|---|
| `--model <model>[,<model>...]` | Each model is a binding on the adapter the case's role is bound to. May be given more than once. One model alone is the plain replay above. |
| `--binding <adapter>[/<model>]` | A binding that names its adapter: an id under the spec's `adapters`, whose block there is the adapter's settings. The model is everything after the first slash, in that adapter's own words, so it may hold slashes and colons. Without a model the adapter uses its default. May be given more than once, and alongside `--model`. |
| `--repeat <n>` | Run every case under every binding `n` times. Default 1. One run says little about a model: agents vary from run to run. |
| `--max-usd <n>` | A ceiling in dollars over the whole comparison. See below. |
| `--seed <n>` | The number the order of runs is drawn from. Default: a new one each time, printed and kept in the comparison. Give one to get the same order again. |

Each case under each binding, each time, is one replay as described above, in its own
workspace and on its own branch (`replay/<node>-<stamp>-b<n>-<binding>-r<repeat>`), with
its own `report.json`. Runs go one at a time. Within each repeat the order of the bindings
is shuffled anew for every case, so no binding is always the one that runs first, or
while the machine is busiest, and the order used is printed and kept.

It costs cases × bindings × repeats agent runs, each capped by its case's own limits.
Before the first run the log says the worst case: every run at its case's task limit in
dollars.

`--max-usd <n>` puts a ceiling over all of it, and it fails closed. Before anything is
started it refuses, with the reason:

- a case whose dollar limit is missing, zero, or not a number. Nothing would bound one
  run of it. Give the engagement `policy.budgets.perTask.usd` before recording cases you
  mean to compare;
- a binding whose adapter does not declare `budgetUsd` as `harness` (see
  [Guarantees](spec-reference.md#guarantees)). The ceiling rests on no run spending more
  than its task limit, so it is only offered where the adapter stops a task at that
  limit. An adapter that checks the limit after the task has ended, or not at all,
  cannot be run under a ceiling;
- a first run whose own task limit is over the ceiling.

Then, before each run, what is counted so far plus that run's task limit is compared
with the ceiling. The first run that could pass it is not started, and neither is any
run after it. Each is a `not run` row that says the ceiling stopped it, and the command
exits 1.

What is counted is the spend each run reported, in tenths of a cent, each figure rounded
up. When what a run spent is not known, it is counted at its task limit, the most it was
allowed, and the output names the binding as one the ceiling could not be kept for. That
covers a run that reported no spend, one that reported something that is not a number of
dollars (negative, `NaN`), and one that went wrong while its agent was running. A zero is
never assumed.

If what is counted still goes past the ceiling, a run spent more than its task limit:
the adapter's hold on the limit failed. The output says `THE CEILING WAS PASSED` and by
how much, the comparison file carries `ceiling.exceededByUsd`, no further run is
started, and the command exits 1.

The ceiling counts agent spend only: what the checks cost to run is not in it. Without
`--max-usd` there is no ceiling over the comparison, and a case's limit is only checked
for being a number.

Every binding is resolved to an adapter before the first run, and a binding whose adapter
cannot replay stops the comparison there, before anything is spent. Two things can go
wrong once runs are under way, and the rest go on after either; the command then exits 1:

- A replay **refused** before its agent was dispatched (the case's commit is gone, its
  patch no longer applies) is a `not run` row that says why. It spent nothing.
- A run that went wrong **after** its agent was dispatched (the adapter lost the task, a
  check could not be run) is an `errored` row with the first line of the error. A task
  still running is cancelled. The workspace is kept, and the log and the row say where.
  It may have spent: its spend reads `not reported` unless the agent had already exited
  and said.

### The command line is read strictly

Replay, like every command (see "How a command line is read"), refuses a command line it
cannot read, with exit 2, before anything is built or run: a flag that is not one of its
own, a flag that takes a value and has none (`--max-usd` as the last word, or
`--model --json`), a value given twice to a flag that takes one (`--model` and `--binding`
may be given more than once), a value given to `--keep` or `--json`, and a number that is
not one. A value is written `--flag value` or `--flag=value`; both work for every flag
that takes one. `--repeat` is a whole number from 1 to 1000 and `--seed` is a
whole number from 0 to 2147483647. A name given both to `--model` and to `--binding` is
refused, since the two rows could not be told apart: write the adapter's model too,
`--binding <adapter>/<model>`.

When it is done it prints a table per case, in the order run:

```
n1/implement  (/repo/.percheron/evidence/n1/checks/case-implement-g0r0.json)
binding      run  passed  spend         turns         seconds  first failure
opus         1    passed  $1.84         31            412
sonnet       1    FAILED  $0.52         40            300      verify: ./gradlew test
ollama/qwen  1    FAILED  not reported  not reported  95       the agent exited failed
order run: 1: opus, sonnet, ollama/qwen

seconds are the agent's run, without the checks. seed 1804289383. comparison /repo/.percheron/replays/comparison-20261220101500.json
```

- **passed** is `passed`, `FAILED`, `no verdict` (nothing to check), `not run` (refused
  before its agent was dispatched, or stopped by the ceiling) or `errored` (went wrong
  after its agent was dispatched).
- **spend** and **turns** are what the adapter reported. `not reported` means the adapter
  did not say, or said something that is not a number of dollars; it is never printed as
  0. A `$0.00` is a reported zero.
- **seconds** is the agent's run alone: the adapter's own figure, or replay's clock from
  dispatch to exit (to the nearest poll, five seconds) when it gives none.
- **first failure** is the first check command that failed, or how the agent exited when
  it did not exit `done`. `(2 not run after it)` counts what that failure kept from
  running: the later commands of its step and the check steps after it. The row's `notRun`
  and the run's report name them.

`--json` prints the same thing as data, and `<stateDir>/replays/comparison-<stamp>.json`
keeps it: the seed, the bindings, and per case the order run and one row per run with
`passed`, `usd`, `turns`, `seconds` (`null` where not reported), `failed`, `why`, `notRun`
(the report's lines of that name, when it has any) and the path of the run's own report. A row that did not run to its end says which way:
`refused`, `stopped` (the ceiling) or `errored`, the last with `workspace`. With
`--max-usd` it also has `ceiling`: the ceiling, the worst case, what was counted, the
bindings whose spend was not known, how many runs were not started, and `exceededByUsd`
when the ceiling was passed.

A run of a comparison adds `binding`, `repeat`, `agent.turns` and `agent.seconds` to its
`report.json`. A plain replay (one binding, once) prints and returns what it always did:
`--json` is the list of reports, and each report has the keys it had before comparisons
existed, with or without `--max-usd`.

Replay runs only on an adapter that declares `detachedWorkspaces`, which today is
`local-subagent`. What that asks of an adapter, and why `sandbox` and `t3` do not meet
it, is in [extending](extending.md#an-adapter-a-replay-can-run-on). A model of another
vendor, or a local one, is compared by writing an adapter for it that does and naming it
with `--binding`.

## The knobs

**Guards** live under `pipeline.guards` and bound one traversal of the pipeline.

- `maxRounds` is per loop-back edge. A route from a step to an earlier step, or to itself,
  is a loop-back, and each such edge is counted on its own. `maxRounds: 3` means that edge
  may be taken three times; the fourth attempt escalates the node and the guard event names
  the edge. Separate counting is why a formatting slip caught by `validate` does not use up
  a round meant for critique findings.
- `maxHops` is the total number of step transitions in one traversal. It is a runaway
  detector, not a tuning knob. Set it above the longest legitimate path including every
  permitted round.

Both restart when a human reopens the node. Spend does not.

**Budgets** live under `policy.budgets`.

- `perNode.usd` is checked at dispatch. A step is not dispatched when the node has already
  spent that much, and the headroom that remains is passed to the task as its own ceiling.
  A task that exits `done` is never killed for having overshot; the next dispatch is where
  the guard bites.
- `perNode.dispatchFloorUsd` treats thin headroom as exhausted, so a node is not sent a
  task that dies on its first call.
- `perTask.usd`, `perTask.maxTurns`, `perTask.wallClock` are enforced by the adapter. For
  the local adapter they become `--max-budget-usd`, `--max-turns`, and a deadline after
  which the process is killed. Hitting one is reported as a `failed` exit with a named
  violation, which the retry receives as feedback.

**Concurrency** is `scheduling.maxConcurrent`: a node starts, or comes back from `retry`,
only while fewer than that many nodes are live and unparked. A node counts from the tick
it enters the pipeline, one tick before its first task exists. Parked nodes do not count.
A node that leaves a gate does not wait for a place, so when several gates clear together
more than `maxConcurrent` nodes can be live for a while. Within a node, a parallel group
dispatches all its members at once.

**Re-runs** are `retryUnrelated` on a check step. A test suite shared by many slices fails
for reasons that are nobody's: a test container that did not come up in time, a port in use.
With `retryUnrelated: 1`, a failure whose named tests all lie outside the node's diff is run
once more before it costs an implement round. The first attempt's output is still filed as
evidence with a `-try1` suffix. A failure that names no test, names a test in a package the
node changed, or is a lint failure, is never re-run.

When the re-run passes, the controller has seen a flaky test for itself: the same command
failed and passed with nothing changed between. It writes a `flaked` event naming the
command, the tests and the filed output. `percheron status` lists those tests, most often
first, with the nodes they interrupted; `status --json` carries the same list as `flaky`.
A re-run that fails again is an ordinary failure and records no flake. Only this is
counted: a test is never called flaky from how its failure reads.

**Dispatch** requires every `dependsOn` node to be done, the provider to report the node
ready, no provider hold on the node, and a free slot. A held node is never dispatched; the
reason is shown in `run --plan`.

## Before the first real run in a new environment

`percheron selftest <spec> [--nodes <n>] [--base <branch>] [--poll-ms N]` sends a trivial node through
every step kind the spec uses, on the spec's own adapters, roles, models and ledger, with
as many nodes at once as `scheduling.maxConcurrent` allows. Run it on a new machine, a new
sandbox image or a new set of credentials before real work is dispatched. A fault found
here costs well under a dollar a node (60 cents for one node through an implementer, a
reviewer and an opus critic, in January 2027); the same fault found by real work costs a
round per node.

What it keeps from the spec and what it replaces:

| In the spec | In the self-test |
|---|---|
| Step ids, kinds, parallel groups, roles, adapters, models | Kept |
| An agent step's contract | A writing step creates and commits one file; a read-only step runs `git log` and `git diff` and hands in what the real step hands in |
| A check's commands | Never run. Each is replaced by a probe that its program exists in the environment (`./gradlew`, `terraform`). A check may apply a plan; the self-test must not |
| A human gate | Passed straight through and listed as not exercised |
| Routes on failure | Every failure stops the node: a fault is reported, not worked round |

It prints one line per step with how many nodes got through it and, where one did not, the
first thing that went wrong, in the agent's or the check's own words. Exit code 0 means
every node got through every step.

It runs real agents, so it spends a little (a few cents per agent step per node). With an
adapter that pushes, its branches (`selftest/<stamp>/selftest-<n>`, cut from the base the
engagement's nodes use, or `--base`) stay on the remote: delete them afterwards. It runs as
its own engagement, `<name>-selftest-<stamp>`, so its events are in the ledger and the
graph beside the real ones and can be asked about the same way.

What it does not show: that a check's commands pass, that a gate's observer hears from the
forge, or that the real contracts can be followed. It shows that every kind of step can
start, do the least a step of its kind does, and hand in.

## Sent back with nothing changed

When a step fails and its route goes back to an earlier step, the controller notes what
the node's workspace looked like: the commit it is on and anything not yet committed. If
the same edge is taken again and the workspace is exactly as it was, the agent did nothing
about the failure it was handed. Judging the same work a third time can only say the same
thing, so the node escalates there:

```
ESCALATED: no progress on validate->implement: sent back twice with no change to the workspace; last failure: ...
```

The usual cause is a failure the work cannot fix: a tool the sandbox lacks, a check that
looks for the wrong thing, a reviewer that cannot write its findings. Read the agent's
closing sentence for the round (`percheron graph <spec> runs --node <key>`, or the
`summary` on the `exited` event): an agent handed a failure that is not its to fix
usually says so. Fix the cause, then `retry` or `reopen`. Either starts the count again.

Two things count as no change besides an untouched workspace. The same content committed
again (an amend, an empty commit) is no change: the guard compares what the workspace
holds, not which commit it is on. And when a check sends the work back twice with exactly
the same failure, and what the agent changed in between touched nothing that failure names
(no file it mentions, no file of the same name, nothing in the package of a failing test), the agent redid its
work instead of answering the failure:

```
ESCALATED: no progress on validate->implement: the same failure twice, and the change in between touched nothing it names; last failure: ...
```

The failure is compared whole, with only timings left out, so a failure that moved to
another line or another value is a new failure. A failure that names no file at all is
never held against a change. Both rules lean toward letting the work go on: `maxRounds`
is still there behind them.

This looks only at steps that write to the workspace, and only at a workspace that is a
git checkout the adapter can reach. Where it cannot see, it does nothing, and `maxRounds`
is the limit as before. `guards.noProgress: off` in the spec turns it off.

## The scorecard

`percheron report <spec>` says how the work went, from the ledger alone. It starts nothing
and needs no adapter credentials. It is a set of measures, never one number: a single score
hides which part moved. For an engagement of seven nodes it prints something like this:

```
shed-feature: 7 of 7 node(s) done · 0 escalated · spend $21.40

quality    first pass 43% of done · sent back 6 time(s) within a pass · 1 rerun(s) from the start · 7 of 52 agent run(s) did not end done
flow       lead time 58m (median, first dispatch to done) · added up over every node: agents 49m, checks 2h 41m, waiting at gates 1h 52m
cost       $3.06 per node done · rework $8.12 (38% of spend)
autonomy   a person acted 7 time(s) as the pipeline asks and 1 time(s) besides · 1.0 node(s) done per gate cleared
decisions  0 ruled, 0 overruled (n/a) · 0 without a ruling · 0 that do not say what would prove them wrong
machinery  0 escalation(s) · 1 flaky check run(s)
```

Below that come the same measures per group and the cost per role. `--nodes` adds a row per
node, and `--json` gives everything, with times in milliseconds.

| Measure | How it is counted |
|---|---|
| first pass | Of the nodes this engagement took to done, the share that got there with no loop-back, no rerun and no refusal at a gate. |
| sent back | Loop-backs taken: the highest round a node was dispatched in, added up over its reruns. |
| reruns | Times a node went back to the start of the pipeline: a reopen, an overrule, a changed input from an earlier stage. |
| not done | Agent runs that exited `failed` or `blocked`. With `--nodes`, the steps that did not pass, failed checks included. |
| lead time | First dispatch to done, per node. The line gives the median. |
| agents, checks, gates | Time agents ran (the members of a parallel group both count), time check commands ran, and time parked at gates since cleared or refused. |
| rework | Spend on every run dispatched after a node's first pass: in a later round, or after a rerun. |
| a person acted | As the pipeline asks: gates cleared and decisions confirmed. Besides: reopens, retries, refusals and overrules. A gate the controller clears itself (`decisions-ruled`) is nobody's act, and neither is a reopen the controller made, nor a gate the forge refused (`failedOn`). |
| done per gate | Nodes taken to done for each gate a person cleared. With one merge per node this is 1.0. |
| overruled | The overrule rate over every decision class; `percheron precedents` has it per class. |
| do not say what would prove them wrong | Decisions standing with no `wrongIf`. A count for a person to read: nothing is refused or held on it. |

A **group** is the larger piece of work a node is part of, as the provider knows it. For em
it is the storyline a slice is declared in; in a work plan it is the node's `group`. It is
usually what a person hands over, where the node is only what gets dispatched, so the
per-group rows are the ones to compare between runs. Nodes with no group are listed
together as `(no group)`.

Two of these numbers are the ones to watch as the pipeline improves. *A person acted ...
besides* is how often the work needed someone it was not meant to need. *Done per gate* is
how much finished work each act of assessment lets through: it stays at 1.0 for as long as
every node has its own merge.

When a check step reports measures (see `kind: check` in the spec reference), the card ends
with a table of them: per measure, how many nodes have it, the mean, the lowest and highest
value, and the node with the lowest. A node counts at its latest value, so a measure that
improved after the work was sent back shows as improved.

What the card cannot say: a node finished before the engagement ran anything on it is
`adopted` and has no measures. Checks have a duration only on ledgers written since it was
recorded; before that the card says `n/a`, never zero. A wait at a gate that is still open
is not counted. The card gives findings as one line of totals; what kind they were is
`percheron findings`, below. And nothing here knows of a defect found after a node merged.

## What reviewers found

`percheron findings <spec>` adds up what the reviewing steps found, from the ledger. It
starts nothing.

```
shed-feature: 9 finding(s) over 24 review pass(es), 17 of them clean · 2 blocker · 4 major · 2 minor · 1 model-gap · 5 answered as resolved · 1 dropped

by class (passes failed: review passes in which the class had a blocker or a major)
class          findings  passes failed  blocker  major  minor  model-gap  nodes  raised again  found by
replay-safety  3         3              2        1      0      0          2      1             critique:3
test-honesty   2         2              0        2      0      0          2      0             critique:1 review:1
project-rule   3         1              0        1      2      0          3      0             critique:2 review:1
spec-fidelity  1         0              0        0      0      1          1      0             review:1

cited on more than one node (a check or a contract line would answer each of these once)
against             class          nodes  times  where
constitution.md:88  replay-safety  2      2      my-holds, my-loans
```

The numbers above are made up to show the layout.

Read it from the top. A class is listed by what it cost: the review passes it failed, then
how many findings it had. A class that fails passes on several nodes is work the pipeline
keeps paying a reviewer to find. The second table is the sharper form of the same thing: a
rule or a spec line cited on more than one node. Each row there is a candidate for a check
step, or for one more line in a role contract, so that the next node does not get that far.

- **raised again** counts a finding the same step had already made on the same node,
  against the same citation, on its pass before. It is the work being sent back and coming
  back unfixed.
- **dropped** lists what the controller refused and why. Many drops for one step mean its
  contract or its model is not keeping to the format, or that the class list has no place
  for something reviewers keep seeing.
- **what people wrote when they sent work back** lists the reason given at each reopen and
  each refusal at a gate. These are corrections no reviewing step made. One that recurs is
  the same signal as a recurring finding, from further downstream.

The sentences are not in this report, because they are not on the ledger. Each `found`
event names the findings file and, per finding, the line it is on.

Which class a finding belongs to is the reviewer's judgment, and two reviewers can file one
defect under two classes. The citation is the steadier key, which is why the second table
groups by it. A citation is matched as written, ignoring case and spacing: `§Invariants`
and `slices/my-loans.md:14` are two citations even when they name one line.

A ledger written before findings were recorded has none, and the command says so.

## Asking the graph

With the ledger in the ledger service and a graph database beside it (see
`server/README.md`), `percheron graph <spec>` lists the questions the graph answers by
name, and `percheron graph <spec> <question>` asks one about this engagement:

| Question | Answers |
|---|---|
| `nodes` | every work item: state, runs, rounds, reopens, escalations, spend |
| `stuck` | work items that need a person, with the last thing recorded about each |
| `repeated-failures` | checks that failed the same way more than once, and how many commits fell between |
| `cost` | runs and spend per role, model and step, and how many runs did not end done |
| `timeline --node <key>` | what happened to one work item, in order |
| `runs --node <key>` | each run on one work item: who, exit, cost, what the agent said, the commit |
| `decisions` | decisions by class: made, confirmed, overruled, waiting |
| `rulings --class <class>` | what a person ruled on that class of question, in every engagement |
| `specs` | the design documents the work carries out: the version planned against, how the work ended, decisions that cite the document |
| `symbols` | the code this engagement's work touched, by name, and the other work items (in any engagement) that touched the same code |
| `standing-rules` | standing rules in force in other engagements: what a new run here is handed as precedent |

`--json` gives the rows with `position` and `head`: the last event the graph had read and
the last one the store held. The graph is built from the ledger and can be behind it; the
command says so when it is. Nothing the controller decides depends on the graph, so a
graph that is down or behind never stops a run. The command needs `PERCHERON_LEDGER_TOKEN`
if the service has one, and no adapter credentials.

## The code a node touched

With `symbols` in the spec, a finished node gets one more line in the log and one more
event in the ledger:

```
[percheron 18:40:02] my-account: 14 kotlin symbol(s) touched in 3 file(s)
```

Each symbol has an id that is the same on every run: the repository, the package, the
enclosing classes and the name, for example
`github/acme/shed/com/shed/account/Account#close().`. A function carries its parameter
types as written (`on(ToolAdded).`), so event handlers that share a name are separate
symbols. In the graph a symbol is one `CodeSymbol` however often it is touched, so
`percheron graph <spec> symbols` can say which other work changed the same function, and
a pull request leads to the code it changed.

What this is not: it reads the text of the changed files, not the compiled program. It
needs no build and works on a branch that does not compile. It does not know who calls a
function, and a function whose parameter types change is a new symbol. A file the parser
could not fully read is named under `partial` in the event; what was read from it is still
recorded. Deleted declarations are not recorded. Nothing routes on any of this: if the
symbols cannot be read, the log says why and the node is done all the same.

## What a node's end states mean

**DONE.** The node routed to `node-done`, which in the usual pipeline means the human gate
cleared. The provider's state is whatever `onGateCleared` names.

**Parked.** Waiting for a human. The run settles with parked nodes still parked and exits
0. Start it again after merging; the observer picks the merge up within one poll. The
exception is a node parked at a gate the forge can refuse (`failedOn`): the run stays up
for it. See "A gate the forge can refuse".

**ESCALATED.** Terminal until a person acts. Three causes: a guard tripped, a step routed
to `escalate`, or a human rejected a gate. The reason is in the log, the `escalated` event
and the `guard-exceeded` event if there was one. The provider's state is `onEscalate`.

An escalation is the designed outcome for something no retry will fix: a spec gap, a rule
that two slices disagree about, a decision only the project owner can make. Read the
continuation note and the findings, decide, write the decision down where the next agent
will read it, then `reopen` with the decision as feedback.

**Held.** Not an end state but looks like one: the node never starts because the provider
holds it, for example because an upstream slice lies outside this engagement. Fix the
cause in the provider's world, or accept that this run will not build it.

## Reopen, retry, reject and accept

All four are run with the controller stopped, and each refuses while one is at work on the
engagement: it names the controller and changes nothing. `percheron stop <spec>` first,
give the command, then `percheron run <spec>` again. The agents keep working while the
controller is stopped. `run --once` is refused the same way when the ledger is a file.

The reason is the ledger in a file. The controller reads a node, works on it and writes
it back, so a command given during a run can be written over by the controller's next
write. That happened once before the commands refused: a sign-off was recorded and the
node stayed parked.

**The ledger's lock.** What refuses is a lock file beside the ledger,
`ledger-<engagement>.json.lock`. Whoever writes takes it first: `run` for as long as it
runs, a command for the moment it takes. Taking it is a single step, so two processes
that try at once cannot both get it, and a `run` cannot start while a command is halfway
through. The file says who holds it: the pid, the host and the command. Reading takes no
lock, so `status`, `report` and the rest work during a run.

- A holder that was killed leaves its lock behind. The next command sees that the process
  is gone and takes the lock over; nothing needs doing.
- A lock from another host cannot be checked from here and is taken as held. If that host
  or container is gone, delete the file the message names.
- `the ledger's lock was left half cleared`: a process died in the few file operations it
  takes to clear a stale lock. Delete the `.lock.break` file the message names.
- The lock is for one machine. It has been tested on a local disk only, not on a network
  share, and two containers with the same hostname that share the directory read as one
  host. Controllers on more than one machine use the remote ledger.

`percheron reopen <spec> <node>... --reason "<why>" [--feedback "<note>" | --clear-feedback] [--update-base] [--done] [--by <name>]`
takes a node back to the entry step in a new generation. Rounds and hops start at zero.
The provider's state moves to `onReopen` first so a provider hold does not refuse the
dispatch. The reason is recorded in the event log.

- **Which nodes.** An escalated node, or one that is under way: stop the controller, then
  reopen it. A task still running on it is cancelled first. A node that has not started
  has nothing to reopen.
- **Several at once.** Name as many nodes as the answer applies to. They get the same
  reason and the same note, and every one is checked first: a mistyped key reopens
  nothing. This is the way to answer a question that stopped several nodes.
- **`--done`.** A node that is done is reopened only with `--done`, because its work was
  accepted. It goes through the pipeline again on its own branch, and its gate wants an
  acceptance newer than the reopen. Nodes that depend on it and have not started wait
  until it is done again. Where the provider records the node as `merged`, the spec must
  name `transitions.onReopen`, or the next run would adopt it as done again; the reopen is
  refused until it does.
- **A hold that stays.** After a reopen the controller asks the provider whether it still
  holds the node, and warns if it does. That happens when the spec has `onEscalate` and no
  `onReopen`: em keeps the node `held` and the next run will not start it.
- **`--feedback`.** By default the last recorded failure rides along to the agent that
  redoes the work. `--feedback` replaces it with your note, prefixed "human note:", and
  also hands the note, as the fact `humanNote`, to every agent that works on or judges
  the node from then on: implementer, reviewer, critic, verifier, judge. Their contracts
  say the note is binding and that work following it is not at fault for following it. A
  ruling only the implementer has seen is a defect to the reviewer, and the node goes
  round in circles. `--clear-feedback` removes both.
- **`--update-base`.** First brings the node's branch up to date with its base: the
  adapter fetches the base with its own credential, merges it into the branch and pushes.
  Use it when something the work is judged against changed on the base after the node
  began, such as a corrected document. If the merge conflicts it is undone, the files are
  named, and the agent is told to merge `origin/<base>` by hand before anything else. The
  event `base-updated` records the branch's commit before and after. The local adapter does
  the same in the node's worktree, with a plain merge of the local base and no fetch or
  push; the agent is then told to merge `<base>`. A worktree with uncommitted changes is
  refused, and nothing changes.

A note changes what the agents are told. It does not change the documents: where your
note and a document disagree, also correct the document on the base and use
`--update-base`, or the next node that reads it meets the same question.

A node put back by `retry` takes a place under `scheduling.maxConcurrent` like a node that
starts. Put five back with three places and two wait their turn.

`percheron retry <spec> <node> --reason "<what was fixed>" [--at <step>] [--by <name>]` puts an escalated node back on
the step it stopped at, in a new generation. Nothing before that step runs again: no agent
task, no new plan, no new pull request. Use it when the cause lay outside the work and you
have fixed it: you signed in again, installed the missing tool, added the exception or the
price a script asked for. Use `reopen` when the work itself has to change. `status --json`
shows the step as `escalatedAt`. The recorded failure is left as it was.

`--at <step>` resumes at another step. A node whose check failed for a harness-side reason
(a wrong path in the spec, a check that did not apply) usually stops at the agent step:
the check sent it back, and the agent said `blocked`. A plain retry would run that agent
again on finished work and spend a round. `--at validate` runs the check again and nothing
before it. It cannot name a step beyond a human gate, and it cannot name an `irreversible`
step other than the one the node stopped at.

`retry` is also the only way an `irreversible` step runs a second time. That is safe only
as far as the step's own commands make it so. `apply.sh` applies the saved plan whose hash
was merged, and Terraform refuses a saved plan once the state has moved. So a retry works
when the apply failed before it changed anything, such as a role that could not be
assumed. After an apply that stopped halfway, the retry is refused by Terraform, and the
node needs `reopen`, a new plan and a new merge.

`percheron reject <spec> <node> --reason "<why>" [--feedback "<note>"]` refuses a parked
gate. The gate's `failed` route runs, usually `escalate`. A note is recorded the same way,
so a following `reopen` carries it to the implementer. With `failed: escalate` the reject
does not send the work back by itself: the command says so and prints the `reopen` that
does. To have a reject send the work straight back, route the gate's `failed` to the
writing step.

`percheron accept <spec> <node>... --by "<name>" [--note "<note>"]` signs off nodes parked
at a `sign-off` gate. `--all` takes every node waiting at one. `--by` is required: the name
is recorded as the gate's evidence and handed to the steps after the gate. If any node named
is not parked at a sign-off gate, nothing is changed. A gate that waits for a merge cannot
be accepted this way; the merge has to happen. Then `percheron run <spec>` carries on from
the gate.

## When several nodes stop on one question

Nodes built in parallel meet the same gap separately: a route several slices share, a
field two shapers name differently. Each stop is right, and each costs a round.

`scheduling.holdWhen` stops the controller from starting more nodes into it.
`escalatedAtStep: 2` holds new nodes once two stand escalated at the same step;
`unruledInClass: 2` once two nodes have an unruled decision of the same class. Nodes under
way finish. The log says which nodes and why, and a run with nothing else to do stops
instead of idling. Answer the question once, then send the nodes back together with
`percheron reopen <spec> <node>... --feedback "<the answer>"`, or rule on the decisions.
A node a person sent back always starts; the hold lifts when fewer than the threshold
remain.

A standing rule normally answers decisions of its own class. A rule about one mechanism
that turns up under several classes is added with `precedent-add --every-class`; a decision
of any class may then name it in `applies` and is filed under it without a review.

## When the base moves under a parked node

Every node's branch is cut from the base as it was at dispatch. Nodes that pass their
checks alone can still conflict at merge, or break each other without conflicting. A gate
with `whenBaseMoves` closes that gap: when a node parks, and again each time another node
of the engagement finishes, the adapter merges the base into the parked node's branch.

- Nothing new on the base: nothing happens.
- The merge brought something in: the check steps named in `recheck` run again, with no
  agent, and the node returns to the gate when they pass. One that fails takes its own
  `on.failed`, so the writer gets the failure as usual.
- The merge conflicts: it is undone, and the node goes to the `conflicts` step with the
  conflicted files named, or escalates when there is none. After `maxRounds` attempts in
  a row it escalates in any case.

A refresh is the harness's doing: it starts a new generation and spends none of the
node's rounds or hops. The ledger records `base-updated` and a `reopened` by the
controller. The sandbox adapter pushes the merged branch, so an open pull request updates.

## Decisions and rulings

Decisions appear when a pipeline step lists `decision` under `produces`. Rule on them with
the controller stopped: `rule`, `rule-batch`, `precedent-add` and `precedent-retire` refuse
while one is at work, in this engagement or in an earlier one the ruling lands in. Nothing
is recorded when any of them refuses. `--dry-run` is always allowed.

`percheron decisions <spec>` prints the review queue: decisions no one has ruled on,
ordered by how hard each is to undo, then by how many nodes were handed it, then by how
unsure the agent was. For each it shows the id, the question, every option with the chosen
one starred, and the basis.

```
checkout-2026-11: 1 decision(s) awaiting a ruling, 3 on the ledger

checkout-2026-11/place-hold/hold-expiry-unit  v1  [in-force]
  class field-shape · costly to undo · confidence medium · consumed by 2 node(s) · made at place-hold/implement
  Q: Is a hold's expiry stored as a duration or as a timestamp?
  * duration: Days from placement
    timestamp: An absolute expiry time
  basis: slices/place-hold.md:31
```

A `wrong if:` line follows the basis: what would show the choice to be wrong. It is the
agent's own sentence, kept so that the decision can be checked against what happens later.
The contract asks for one on every decision. A decision without one is kept and has no
such line; `percheron report` says how many there are.

`--stale` lists the decisions whose basis no longer reads as it did, whether or not anyone
has ruled on them. When a decision is recorded, the controller pins each `path:line` it
cites with a hash of that line. The command compares the pins with the files as they are
now and says which way each one went:

```
checkout-2026-11/place-hold/hold-expiry-unit  v1  [confirmed]
  ...
  basis: slices/place-hold.md:31
  wrong if: A hold has to lapse at a fixed time of day.
  basis slices/place-hold.md:31: the line no longer reads as it did when this was decided
```

| The line | Means | Listed by `--stale` |
|---|---|---|
| is where it was and reads the same | the basis holds | no |
| reads the same on another line | text was added or removed above it | no, but the decision says so |
| is not in the file any more | it was reworded or deleted | yes |
| has no file | the file was moved or deleted | yes |
| could not be read | git failed: nothing is known about the line | no: it is an error |

This is a flag and not a verdict. A line can be reworded and still say the same thing, and
nothing reruns because of it: a person reads the line and, if the choice no longer stands,
overrules the decision in the usual way. A confirmed decision is listed too, because a
ruling was given on the line as it read then.

The files are read with `git show` in the repository the engagement works on: the
adapter's `repoRoot`, or the repository the spec is in when none is named. Where the
command is typed and where the spec sits do not matter, so a spec kept beside a clone
(`adapters.local-subagent.repoRoot: toolshed`) reads the clone. They are read from the
node's branch while that is ahead of that checkout, and from the checkout once the branch
has been merged or is gone. So the command needs the repository, and a branch that exists
only on another machine is compared against the checkout.

"The file is no longer there" means git looked and the commit has no such file. When git
could not look (there is no repository at `repoRoot`, a ref cannot be read), the basis is
not judged: the decision's line reads `could not be read (git ... failed in <repoRoot>:
<what git said>)`, in `--json` its standing is `unread` with an `error`, it is not counted
or listed as stale, the reason is printed once on stderr, and the command exits 1. The
decisions are still listed, so a ruling does not wait on git. Only `path:line` citations are pinned: a rule
id, a section name or a URL is not, and a decision that cites only those never goes stale.
A file named with no directory is taken for a file when it has an extension
(`constitution.md:40`) and for a rule id when it has none, so `Makefile:3` is not pinned.
A decision recorded before pins existed has none. Leading and trailing spaces are ignored,
so re-indenting a line is not a change. The ledger holds the hash and never the line.

When an agent cites a line that is not there, the decision is kept and the `decided` event
names the citation under `unpinned`.

`--all` adds decisions that are already ruled or superseded, and decisions made by a node
that is no longer in the plan. Those last ones stay on the ledger but nothing can rerun or
withdraw them, so they are left out of the queue and the review file. `--json` prints the same data
for a script.

### A review session

Rule on many decisions in one sitting with a review file.

`percheron decisions <spec> --template > review.yaml` writes one entry per waiting decision,
with its question, options and basis as comments and an empty `ruling`.

```yaml
by: operator
rulings:
  - decision: "checkout-2026-11/place-hold/hold-expiry-unit"
    # class field-shape · costly to undo · confidence medium · consumed by 2 node(s)
    # Q: Is a hold's expiry stored as a duration or as a timestamp?
    # * duration: Days from placement
    #   timestamp: An absolute expiry time
    # basis: slices/place-hold.md:31
    ruling: overrule
    choice: timestamp
    reason: "the pickup notice quotes the date"
```

Fill in `ruling` with `confirm`, `except` or `overrule`. An overrule takes `choice` (one of
the options) or `own` (your own option, in quotes). `except` and `overrule` need a `reason`.
`classWide: true` makes the ruling a case precedent. Leave `ruling` empty to skip an entry;
it stays in the queue.

`percheron rule-batch <spec> review.yaml --dry-run` checks the file and prints which nodes
would be reopened. Without `--dry-run` it records every ruling and then reopens each
affected node once, with all the rulings that touch it as feedback. If any line is wrong,
nothing is recorded.

Prefer this to ruling one at a time. Each single `rule --overrule` reopens nodes there and
then; a batch reopens each node once however many of its decisions you overruled.

### One decision at a time

`percheron rule <spec> <decision-id> --confirm` records that the choice stands.

`percheron rule <spec> <decision-id> --except --reason "<why>"` records that the choice
stands with an exception. The reason is required.

`percheron rule <spec> <decision-id> --overrule <option-id> --reason "<why>"` replaces the
choice with another of the recorded options. The reason is required: it is what the redone
work is told. The command prints the nodes it reopened, split into those that consumed the
decision and those downstream of them. Each reopened node starts a new generation, as with
`reopen`, and a running task on it is cancelled first. A node that is already done is
reopened too, including one whose branch has merged, so read the list before you confirm.

Add `--dry-run` to any of the three to see what would be recorded and reopened without
writing anything. Add `--by <name>` to record who ruled; the default is `operator`.

If none of the agent's options is right, write your own:
`percheron rule <spec> <decision-id> --overrule-with "<your option>" --reason "<why>"`. The
option is added to the record and becomes the choice.

Add `--class-wide` to any ruling to make it a case precedent: later agents deciding a
question of the same class are shown what you ruled and why.

`percheron precedent-add <spec> --class <class> --text "<the rule>"` writes a standing rule.
It is in force at once and is handed to every dispatch from then on. It does not reopen
anything by itself; rule on the decisions it contradicts to send that work back. Add
`--from <decision-id>` to record which decisions prompted it, once for each decision.

`percheron precedent-retire <spec> <rule-id> --reason "<why>"` stops a standing rule being
handed out. It stays on the ledger.

`percheron precedents <spec>` lists the precedents in force, then one line per decision
class: how many decisions, how the latest ruling on each came out, and the overrule rate.

```
rulings per decision class (overrule rate = overrules / ruled; exceptions are not overrules)
  invariant             19 decision(s) · confirm 16 · exception 3 · overrule 0 · unruled 0 · rate     0%
  actor                  6 decision(s) · confirm 1 · exception 1 · overrule 4 · unruled 0 · rate    67%
```

An agent that records a decision only to show how it applied a standing rule names the rule
in the decision's `applies` field. If that rule is in force for the decision's class, the
decision is filed under the rule: it shows as confirmed by `rule/<id>` under
`decisions --all`, it does not appear in the review queue, and it is counted as "filed under
a rule", outside the overrule rate. You can still rule on it by id. A decision whose
`applies` names no such rule goes to the queue as usual, and the `decided` event says so.
Read the filed ones now and then: an agent can cite a rule for a choice the rule does not
settle.

### Standing rules from other engagements

A standing rule is written in one engagement. With the ledger in the ledger service and a
graph beside it, a task in any other engagement is also handed the standing rules that are
in force elsewhere, when their class is one this engagement declares in
`decisions.classes`. They arrive in the same file as the engagement's own precedents,
each marked `from: <engagement>`, and the agent is told that such a rule holds here too
unless something about this work makes it not fit, in which case it records a decision
and cites the rule. A decision that names one in `applies` is filed under it like any
other standing rule.

What was handed over is on the record: the `dispatched` event lists the rules under
`inputs.precedents`, and in the graph the run has a `used` edge to each.

Only standing rules travel this way. A ruling on one decision, and a class-wide ruling
that nobody has made a standing rule, stay in the engagement they were made in (or reach
a later one through `upstream`). To carry a ruling across engagements, make it a rule:
`percheron precedent-add ... --from <decision-id>`.

The rules are read from the graph at the start of each pass. If the graph cannot be
reached, the run goes on without them and logs the reason once
(`precedents: standing rules from other engagements could not be read ...`). A retired
rule stops arriving once the graph has read the retirement. `decisions.fromGraph: off`
turns this off for an engagement.

### Work in stages

A later engagement that lists an earlier one under `upstream` reads the earlier ledger at
the start of every tick. You do not copy decisions or rulings between the two.

`percheron run <later-spec>` holds each node until the earlier work it rests on is
finished, and logs the reason once:

```
[percheron 10:02:11] place-hold: waiting on an earlier engagement: shape-2026-11/place-hold is still being worked on
[percheron 10:14:40] place-hold: waiting on an earlier engagement: 2 decision(s) in shape-2026-11 have no ruling (first: shape-2026-11/place-hold/hold-expiry-unit)
```

The second line appears only with `wait: ruled`. Rule on those decisions in the earlier
engagement and the node starts on the next tick. Finished means done or parked at a human
gate, so a later stage can start while the earlier one waits for its merge.

`percheron rule <later-spec> <decision-id>` and `percheron rule-batch <later-spec>
review.yaml` accept a decision made in an earlier engagement. The ruling is recorded in the
ledger of the engagement that made the decision, and the command says so:

```
recorded 3 ruling(s): confirm 2, exception 0, overrule 1; 0 left empty
shape-2026-11: 1 ruling(s), reopened 0 node(s)
model-2026-11: 2 ruling(s), reopened 1 node(s): consumed an overruled decision [maintenance-tracking]
  model-2026-11 is an earlier engagement: run `percheron run engagements/model-2026-11.yaml` to redo that work; this engagement picks the change up when it is settled
```

Every ruling in the file is checked in every engagement before any is written. Stop the
controllers of all the engagements named before you rule.

After an overrule in an earlier engagement, do this in order:

1. `percheron run <earlier-spec>` redoes the earlier work.
2. `percheron run <later-spec>` sees that a decision its nodes were handed has a higher
   version. It reopens those nodes and every started node downstream of them, and logs
   `REOPENED (was handed a decision that has since changed in an earlier engagement)`.
3. The reopened nodes wait until the earlier work is settled, then run again. Each is told
   which decisions changed and what they now say. If the earlier branch moved, it is also
   told to merge its base first.

You can run step 2 before step 1 finishes. The later nodes are reopened at once, so no
more is spent on work that rests on the old choice, and they stay held until step 1 is
done.

The ledger records this as an `inputs-changed` event per reopened node, naming each
decision at its new version. A change is acted on once.

A class with a high rate is one where agents are missing a rule. Write it as a standing
rule and watch whether the rate falls on the next work. A falling rate only means something
if you are still reading the decisions; a class nobody rules on shows `n/a`, not zero.

Three things to know when reading the ledger:

- A `decided` event holds one step's whole batch. Its `dropped` list names every decision
  the controller refused and why: no basis, a class the spec does not declare, a choice
  that is not one of the options. It also notes an `applies` claim that was not accepted.
- A task is handed its own node's decisions, those of the nodes it directly depends on, and
  any made engagement-wide. On a rerun, the step's own earlier decisions are marked `yours`
  with their keys, so the agent records a repeated question under the same key instead of
  adding a second decision.
- A `dispatched` event's `inputs.decisions` lists the decisions that task was handed, with
  versions. This is how an overrule finds the work to redo.
- An agent can still absorb a choice without being handed it, for example by reading a
  merged neighbour's code. That dependency is not on the ledger and an overrule will not
  find it. Check the neighbours of an overruled decision by eye.

## More than one controller

With `ledger.remote` set, several controllers can run the same engagement at once: on one
machine for a test, or on several.

Before a controller acts on a node it claims it: it appends a `claimed` event naming
itself and a time one minute ahead, on condition that nothing was written about the node
since it last read the ledger. If two controllers reach for a node together, the store lets
one append through and refuses the other. The log shows both sides:

```
[percheron 05:02:49] a: claimed by controller-5zfkb5nv
[percheron 05:02:49] b: left to another controller, which wrote first
[percheron 05:02:50] b: left to controller-gsfnrewr
```

- A controller renews its claim while it is working on the node.
- A controller that stops renewing loses the claim when its minute is up. Another
  controller then takes the node and carries on from the state on the ledger. Work the
  first one dispatched is not dispatched again, because the task's idempotency key is the
  same.
- A controller that stops on purpose, at the end of a run or on `percheron stop`, gives
  its nodes back at once. Only a controller that dies leaves a claim to lapse.
- A node waiting on its dependencies, or parked at a gate that would not clear, is not
  claimed. Claims are written only where there is something to do.

Three limits to know:

- Each controller needs the node's workspace. Two controllers on different machines do
  not share a filesystem, so a node started on one machine and taken over on another
  needs an adapter whose workspaces live somewhere both can reach.
- The holder of a claim writes without further conditions. Two controllers stay apart
  while the time one takes over a single node in a tick, plus the difference between
  their clocks, is at most half a claim's life: 30 seconds with the default. Past that a
  stalled controller can overlap with its successor. Controllers on different machines
  therefore need their clocks kept together. [The formal model](model.md) checks this.
- `reopen`, `retry`, `reject`, `accept` and the ruling commands are still run with the
  controllers stopped, and they refuse otherwise. With a remote ledger they see a
  controller on this host by its file and one anywhere by a claim that has not lapsed. A
  controller elsewhere that holds no node at that moment is not seen, and one that was
  killed holds its nodes for up to a minute more.

**Who is running.** With a remote ledger nothing refuses a second `run`: the claims keep
controllers apart, and a pid means nothing between containers, where every controller is
process 1. `percheron status` reads the ledger and says which controllers hold nodes and
how many each. A controller with nothing to do holds no claim, and is seen only from its
own host.

Each controller leaves `controller-<engagement>@<host>-<pid>.pid` in the state directory
and removes it when it exits. `percheron stop` signals every controller of the engagement
on its own host. One that runs in another container cannot be signalled from outside it;
`stop` names the host that controller gave, which for a container is the name `docker
stop` takes, and exits 1. A controller that was killed leaves its file behind: one from
this host is cleared the next time anything looks, one from a container that is gone has
to be deleted by hand, as `stop` says. Such a file blocks nothing.

Under `deploy/percheron.sh` you do not meet this: its own `stop <spec>` runs from outside
the containers. Each `run` container is labelled with the spec it runs, and `stop` sends
`docker stop` to every one with that label, on that machine.

With the ledger in a file there is one writer, and [the ledger's lock](#reopen-retry-reject-and-accept)
refuses a second `run`. The pid file `controller-<engagement>.pid` is how `stop` and
`status` find the controller.

## Gates cleared by the forge

A `pr-merged` gate clears when GitHub has told the ledger service that the pull request
was merged. Set it up once per repository.

1. Choose a long random secret. Start the ledger service with it in
   `PERCHERON_GITHUB_WEBHOOK_SECRET`. Without a secret the service refuses every delivery.
2. In the repository's settings on GitHub, add a webhook. The payload URL is
   `https://<where the service is reachable>/v1/webhooks/github`, the content type is
   `application/json`, the secret is the one from step 1, and the only event needed is
   "Pull requests". A gate that the forge can also refuse (below) needs "Check runs",
   "Statuses" and "Pull request reviews" as well. "Statuses" is for a gate that sets
   `failedOn.statuses`, for CI that reports through commit statuses (Jenkins, some
   hosted services); leave it out if no gate does.
3. In the spec, name the observer on the gate and say which repository it is:

   ```yaml
   observers:
     pr-merged: { repo: acme/widgets }
   pipeline:
     steps:
       - id: merge
         kind: human
         gate: { summary: "merge the pull request" }
         acceptance: { observer: pr-merged, candidateRef: branch, verdicts: [merged] }
         on: { done: node-done, failed: rework }
   ```

What to expect:

- The gate's evidence on the ledger names the pull request, the merge commit, the head
  commit and the delivery that reported it.
- A pull request closed without a merge is recorded as `closed` and does not clear the
  gate. Use `percheron reject` to send the node back. Closing is not one of the things
  `failedOn` acts on.
- With `candidateRef: branch`, only a merge seen after the node began its work counts. An
  older merge of a branch with the same name is ignored. With `candidateRef: pr` the
  pull request is named by number and no such rule is needed.
- With `candidateRef: branch`, the branch is one of the repository named in `observers`.
  A pull request from a fork is never found by a branch name, whatever its own branch is
  called, so merging one does not clear such a gate. A node whose pull request comes from
  a fork uses `candidateRef: pr`.
- A delivery the service never received leaves the gate parked. GitHub does not send a
  failed delivery again by itself. It lists every delivery of the last three days under
  the webhook's "Recent Deliveries", with a "Redeliver" button; the same is in its API
  (`gh api repos/<owner>/<repo>/hooks/<hook>/deliveries`, then
  `gh api -X POST repos/<owner>/<repo>/hooks/<hook>/deliveries/<id>/attempts`). So after
  the service was down, send again what that list shows as failed. A delivery sent again
  has the id it first had: one the service already recorded is answered
  `{"recorded":0,"duplicate":true}` and changes nothing, and one it missed is recorded.
  The order they arrive in does not matter: a fact says when the delivery says the thing
  happened, and the gate goes by that. The service does not ask GitHub for what it
  missed; that needs a credential it does not hold.
- The service must be reachable from GitHub over HTTPS. Expose only `/v1/webhooks/`. The
  rest of the service is for controllers, and should ask for `PERCHERON_LEDGER_TOKEN`.

### A gate the forge can refuse

Without more, a `pr-merged` gate whose pull request fails its checks, or gets a review that
asks for changes, waits until a person runs `percheron reject`. `failedOn` on the gate lets
what the forge reported take the gate's `failed` route by itself:

```yaml
- id: merge
  kind: human
  gate: { summary: "merge the pull request" }
  acceptance:
    observer: pr-merged
    candidateRef: pr
    verdicts: [merged]
    failedOn: { checks: [test, lint], reviews: changes-requested }
  on: { done: node-done, failed: implement }
```

Where some CI reports through commit statuses, those are named in a list of their own:
`failedOn: { checks: [test, lint], statuses: [continuous-integration/jenkins/pr-merge] }`.

A gate without `failedOn` behaves as it did before the key existed. The rules about check
runs and reviews are the owner's rulings of 2027-01-01. What is said here about commit
statuses, about deliveries that arrive late, and about finding checks by the head commit
was added on 2027-01-02 to apply those rulings to them, and is the owner's to overrule.
That a check run and a commit status are kept apart is the owner's ruling of 2027-01-02:

- **Which checks count.** There are two kinds of report on a commit, and each has its
  own key. `checks` counts check runs, by the name the forge shows on the pull request
  (for GitHub Actions, the job's name). `statuses` counts commit statuses, which is how
  older CI reports, by the context the forge shows
  (`continuous-integration/jenkins/pr-merge`). Both are compared by hash. A check run's
  name is compared exactly, case included. A status context is compared without regard
  to case, because GitHub compares it so (its REST documentation says of `context`,
  "This field is case-insensitive"): `ci/jenkins` failed and then `CI/Jenkins` passed is
  one context that passed, and a spec may name it in either case, once. GitHub's
  documentation does not say that the case of a check run's name is ignored, so two
  check runs whose names differ only in case are two checks. Under either key, `all`
  counts every report of that kind on the commit.
- **A check run and a status are never one check.** Only an app can make a check run;
  any user who can write to the repository can set a status, under any context. So a
  report counts only under its own key. A status is not read for a name under `checks`,
  and a check run is not read for a context under `statuses`: it neither passes it,
  fails it, nor counts as its having reported. A status `build: success` set after a
  check run `build` failed changes nothing, and the gate is refused. The same name under
  both keys is two things, and both must report. The service marks each fact with the
  kind (`report: check-run` or `report: status`), chosen by which event the delivery
  was; a check fact that does not say counts under neither key, and does not hide a
  copy of the same report that does say.
- **An older ledger service.** A service from before 2027-01-02 writes no `report` on
  its facts. A controller of this version reading them counts no check run and no
  status, so a gate with `checks` or `statuses` is never refused by them and stays
  parked for a merge or a person; `reviews` is unaffected. Upgrade the service before
  the controller. Check facts such a service already recorded stay uncounted after the
  upgrade; a check that is run again is counted. A status context with capital letters
  recorded before contexts were folded no longer matches its name in a spec, and under
  `statuses: all` stands apart from newer reports of the same context until the pull
  request's head moves. Both exist only in development stores.
- **When named lists decide.** Not until every named check run and every named status
  has reported on the head commit. Then, if any failed, the node is sent back once and is
  told all of them, so one round of work answers every failure. A named one that never
  reports (a workflow limited to some paths, a misspelt name, a status named under
  `checks` or a check run under `statuses`) leaves the gate waiting for a merge or a
  person, as a gate without `failedOn` waits.
- **When `all` decides.** At the first report of that kind that fails. There is no
  knowing when the last check of a commit has reported: on a repository with apps
  installed, some check suites stay queued for ever. `all` is per key: `checks: all` is
  refused by a failed check run and never by a failed status, unless `statuses` is set
  too, and the reverse. With names under one key and `all` under the other, the `all`
  side does not wait for the names: its first failure sends the node back, and the named
  ones send it back again when all of them have reported and one failed.
- **Which result of a check.** A check run concluded `failure`, `timed_out` or
  `startup_failure` failed. `success`, `neutral` and `skipped` passed. `cancelled`,
  `stale` and `action_required` say nothing about the work and are ignored. A status
  reported `failure` or `error` failed and `success` passed. `pending` is a report still
  to come and is ignored, so a status that failed and is being run again still stands as
  failed until the new result arrives.
- **A check that is run again.** It stands as its newest report of the same kind on
  the head commit says.
  Newest is by when the run finished, not by when its delivery arrived. For a status that
  time is the forge's. For a check run it is the time the app or workflow that made the
  run wrote, so it is believed only up to the moment the service recorded the delivery: a
  run dated in the future counts as finished when it was recorded, and a real failure
  after it stands. Two reports of the same moment stand in the order they were recorded.
  An app or a workflow that can write check runs can still report a pass under a check
  run's name, and a user who can set statuses under a status's context; see "Who can
  report a check" in
  [Enterprise options](enterprise-options.md). One
  that failed, was run again and passed before the controller looked does nothing. Once
  the node has been sent back it stays sent back; a pass that arrives later does not call
  the agent off.
- **Which commit.** Only checks of the commit the branch is on. After the agent pushes,
  checks of the earlier commit no longer count. The commit is the one the node reported
  when the controller has it, and otherwise the one the newest fact about the pull
  request names (it was opened, pushed to, reviewed; a dismissal does not count, since it
  has no time of its own). The checks are then read by that
  commit as well as by the pull request, because the forge names no pull request on a
  commit status or on a check run of a pull request from a fork.
- **A review.** A request for changes stands until its reviewer approves or the review is
  dismissed, whatever has been pushed since. One that was withdrawn before the controller
  looked does nothing. Reviews are ordered by when they were handed in, and a dismissal
  counts whether it arrived before or after the review it dismisses.
- **Once per fact.** A delivery sends a node back at most once, and so does one report
  recorded under two delivery ids (the same run, result, commit and time), whatever was
  recorded between the two. A node that is parked
  again with the same failure standing waits; a new failure, or a new request for
  changes, sends it back again. `guards.maxRounds` bounds the loop, and the no-progress
  guard stops a node whose workspace did not change between two refusals. A node keeps
  track of up to 200 reports it was sent back on and forgets none, and a refusal acts
  on no more new failures than there is room for. So where more failures stand than
  that (under `all`, anyone who can set statuses can post hundreds), the node is sent
  back once on as many as fit, the gate's summary says how many more were not acted on,
  and those never send it back. Once a node has been sent back on 200 reports the forge
  no longer refuses it, and a person does, with `percheron reject`. An agent is given at
  most 20 links for the checks and 20 for the reviews; the ledger's evidence has every
  one.
- **A merge outranks both.** A pull request that was merged clears the gate whatever its
  checks said.

What the agent is told is written by the controller: which named checks failed, on which
commit, that a review asks for changes, and a link to each. Nothing a person or a check
wrote on the forge is in it. The agent reads the logs and the comments itself, so it
needs a credential that can (`gh` in its workspace). A check's name is the one thing the
service would have had to copy that anyone with a workflow can word, so the service keeps
its SHA-256 and compares the spec's names by hash; a fact shows the run's id and link,
not its name.

What to expect:

- **The run stays up.** `percheron run` normally ends when every node is done, escalated
  or parked. While a node is parked at a gate with `failedOn`, it keeps polling instead,
  because only a controller that is running can send the node back. It logs
  `waiting: <nodes> parked at a gate the forge can refuse` once, and ends when those
  nodes are merged or stopped, at `--max-ticks`, or on `percheron stop`. Each poll asks
  the service for the facts about each such node's pull request.
- **On the ledger** the refusal is a `gate-rejected` event whose `by` names the
  controller and whose evidence names each delivery. `percheron reject` writes the same
  event with a person in `by`. `percheron report` counts the second as a person's act and
  not the first; both show in "sent back".
- **In the log:** `gate <gate> refused by observed fact: <what>`.
- **A pull request from a fork** is covered for what is reported to the repository the
  pull request is in. GitHub sends a fork's check runs with no pull request and no
  branch, so they are joined to the pull request by its head commit. If nothing has said
  which commit that is (the node reported none, and no delivery about the pull request
  has arrived since the webhook was added), the gate waits. CI that runs in the fork's
  own repository reports there, and is not read: another repository's checks do not speak
  for this one.
- **Each poll asks twice** for such a gate: for the facts about the pull request, and for
  those about its head commit.

## Workspace confinement

Every agent task runs in the node's worktree. Two layers keep it there, and neither is a
request in the prompt. First, the adapter passes deny rules for every top-level entry of the
main checkout except its own state directory, so file tools and the file commands Claude
Code recognizes are refused outside the worktree. Second, the main checkout's `git status`
is snapshotted at dispatch and swept at collection; anything new is moved to
`.percheron/quarantine/<task>/`, the checkout is restored, and the task exits `failed` with
the escape named. Read-only roles get only `Read`, `Grep` and `Glob`.

The sweep sees a path, not who wrote it. Two kinds of path are never taken for a task's:

- what the provider itself writes there during a run: the work plan's `.state.json`, em's
  `engagements/<slug>.md`;
- anything, when the task being collected was read-only with tools that cannot write. Such
  a task is not failed and nothing is moved.

**Do not write in the main checkout while a controller is running.** A file you create or
change there while a writing task is live is taken for that task's escape: the task fails,
and your file is moved out. It is intact under `.percheron/quarantine/<task>/`, at the same
relative path; the violation in the log and in the node's feedback names the directory.
Move it back once no task is running. Write the next engagement's spec in another clone or
worktree, or wait for the run to settle.

em keeps its engagement ledger in the checkout and rewrites it on every transition, so the
tree is dirty after a run. That is em recording state, not a stray write. Commit the
ledger before you merge node branches, or the merge may refuse to run over it.

Expect some permission denials in agent output. Reviewers in particular try to `cd` into the
main checkout to diff against it. That is the harness doing its job.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| `preflight: N blocking issue(s)` | em's foundation check found a shared event missing from the code | Build the foundation first; percheron refuses fan-out by design |
| `em provider: ... schema ... not supported` | em is newer or older than the provider's pins | Check `em --version` against the `tools` block; upgrade one side |
| A node never dispatches, log says `not ready (...)` | The provider's readiness check fails | Run the provider's own command, for em `em validate <model> --slice-ready <key>`, and fix what it names |
| A node shows `HELD(...)` in the plan | Provider hold | Resolve it in the provider's world; percheron will not override a hold |
| `stopping: ... is held by the provider` | Every node left is held, parked or escalated, or waits behind one | Release the hold in the provider, or add `transitions.onReopen` and `percheron reopen` the node. A reopen without `onReopen` leaves em holding it |
| `no new node is started: N nodes ...` | `scheduling.holdWhen` saw several nodes stop on what is likely one question | Answer it once and `percheron reopen` them together, or rule on the decisions |
| Gate never clears after merging | The observer compares against the node's base (`main` when it names none); the merge went elsewhere, or the branch was rebased | Merge into the node's base in the main checkout; the branch tip must be an ancestor of it |
| `the base branch "main" does not exist` | em plans every slice on `main`, and this repository's default branch has another name | Set `work.config.base` (em) or `defaults.base` (work plan) to the branch the work starts from, such as `master` |
| A check fails with `cannot read <path>` | The command names a file by a path that is right from the spec's directory and wrong from the workspace root | Use `{config.<key>}` for it: a value that names a file beside the spec is rewritten for the workspace. A literal path is written from the repository root |
| A file you wrote in the checkout during a run is gone | The sweep took it for a task's escape | It is under `.percheron/quarantine/<task>/`; see Workspace confinement |
| `git worktree add` fails on dispatch | A worktree with that name already exists | Remove the stale worktree, or set `branchPrefix` so names do not collide. A branch that already exists is reused |
| Task exits failed with `indeterminate` | The `claude` process died without a parseable result | Read `.percheron/tasks/<id>/stdout.json`; reopen or let the retry run |
| Every validate takes a quarter of an hour | Cold compile and a full suite per worktree | Share a build cache across worktrees, or add a cheaper check before the full suite |
| Agent output full of permission denials | Confinement | Normal. Only a quarantine entry means something actually escaped |
| `percheron: ... is not parked` / `is not escalated` | reopen, retry and reject apply to specific states | Check `status`; reject needs a parked node, retry an escalated one, reopen one that is escalated or under way (or done, with `--done`) |
| A check fails for a reason the agent cannot fix and loops to `maxRounds` | The step treats every non-zero exit as the work's fault | Have the command exit with a code of its own for those failures and list it in the step's `escalateOn` |
| `retry: ... has no step to go back to` | The node escalated before it started (a provider `gap`), or the spec no longer has that step | `percheron reopen` |
| Validate fails on a test in another slice's package | A shared test container or port, not this node's code | Set `retryUnrelated: 1` on the check; the implementer otherwise gets the failure as feedback and can declare done without changes |
| Feedback says `KtLint found code style violations` with a path | ktlint writes findings to a report file | Nothing to do: the `KTLINT file:line:col` lines above it are read from that file |
| `the ledger is held: a controller is running (pid N)`, or `a controller for <name> is already running (pid N)` | A second `run`, or a command that changes a node, on an engagement whose controller is at work; or a controller you thought was gone | `percheron stop`, or `percheron status` to see the pid |
| `the ledger is held: \`<command>\` is at work on it (pid N)` | Another command is writing the ledger at this moment | Run it again when that one has finished |
| `the ledger is held: ... on host <other>; if that host is gone, delete <file>` | The lock was taken on another host or in a container, and cannot be checked from here | If that controller is gone, delete the file named |
