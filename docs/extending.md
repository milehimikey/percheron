# Extending percheron

Three seams are designed to be replaced: the provider that derives the graph, the adapter
that runs tasks, and the observer that notices when a human has acted. Each is code
registered by an id; the spec only names and configures it. In 0.0.7 the registry is a
`switch` in `src/run.ts` with one entry per seam, so adding an implementation means adding a
case there. A plugin mechanism will come when there is a second implementation to justify
it.

The contracts live in `src/contracts/`. This page describes them in words; the TypeScript
is the authority.

## Provider

A provider turns something you already maintain into a graph of nodes, and keeps its own
record of business state. The reference provider wraps the em CLI and never reads or writes
an em file directly; everything goes through `--json` commands with pinned schema versions.

| Method | What it must do |
|---|---|
| `info()` | Return an id, a version, and the tool and schema pins the controller should check before running. |
| `parseConfig(raw)` | Validate the spec's `work.config` block and return a typed config. Throw on anything wrong. |
| `preflight(config)` | Return model-wide issues before any fan-out. A blocking issue stops the run. |
| `deriveGraph(config)` | Return every node with its key, the keys it depends on, an ordering hint, and metadata such as branch, base and any hold. Idempotent, recomputed on every call, never cached as authority. |
| `readiness(config, key)` | Say whether one node may start now and, if not, the codes that block it. |
| `nodeContext(config, node)` | Return the small set of things an agent on this node must read first and the named facts it needs. Keep it minimal; this is not a dumping ground. |
| `onTransition(config, key, transition)` | The only write. Record the business state the spec's `transitions` block named, with any refs such as a branch or PR. Idempotent per node and state. |
| `statePaths(config)` | Optional. The files the provider itself writes during a run, as paths. An adapter that sweeps the main checkout for stray writes leaves them alone. A provider that writes inside the checkout and omits this has its own state quarantined and put back. |

Two providers ship. `em` derives the graph from an event model. `workplan` derives it from
a plain YAML list of nodes and dependencies, for work no domain tool describes; it is also
the shortest example of the contract to read (`src/providers/workplan.ts`).

A node may carry a `group`: the larger piece of work it is part of, where the provider
knows one. For em that is the storyline a slice is declared in. The controller does nothing
with it but record it; `percheron report` adds its measures up by it, because a group is
usually what a person hands over, and a node is only what gets dispatched.

Rules: read methods have no side effects. Business state names are the provider's own
vocabulary; the controller writes them and compares them for equality, nothing more.

## Adapter

An adapter is the thin layer between a dispatch and a harness. The same pipeline should run
on a local Claude Code process, a cloud session, or a CI job by swapping this layer. Every
2026 agent product exposes a create-task-and-observe shape; the adapter normalizes it.

| Method | What it must do |
|---|---|
| `info()` | Id, version, how completion is learned (`events` or `poll`), workspace kinds, an honest concurrency ceiling, and `guarantees`: how each guarantee below is kept. |
| `provisionWorkspace(key, {branch, base})` | Create or reuse the node's workspace. The local adapter cuts a git worktree on the given branch from the given base. |
| `releaseWorkspace(ws)` | Tear it down. |
| `createTask(request)` | Start a task. The request carries an idempotency key, the role, the model, the contract path, the node context, the workspace, read-only flag, the artifacts to produce, and limits. A repeated key must return the existing task, running or finished. |
| `status(ref)` | Report running, or exited with a result: the exit, the artifacts found, spend, the number of turns where the harness says, and any violations such as a budget hit or a workspace escape. A figure the harness does not give is left out, never written as zero. |
| `cancel(ref)` | Stop a task, if `guarantees.cancel` says it can. |
| `exec(ws, argv, {timeoutMs})` | Run a command in the workspace and return exit code, stdout and stderr. The controller judges; the adapter only locates and executes. |
| `recordEvidence(key, name, content)` | Optional. File a controller-produced artifact, such as a failing check's full output, with the node's evidence and return a reference. |
| `updateBase(key, {branch, base})` | Optional. Merge the base into the node's branch and say what happened: the commit before and after, and on a conflict the files, with the merge undone. `mergeRef` is the name an agent gives `git merge` to reach the same base. Needed for `reopen --update-base` and for a gate's `whenBaseMoves`. |

Rules the local adapter follows and any adapter should: limits are enforced by the
harness, not requested in the prompt. Read-only means the harness denies writes. A task's
record survives the controller; a fresh adapter can recover a result from disk. A process
that died without a parseable result is reported as failed and indeterminate, never
silently retried.

### Guarantees

Not every harness can keep every rule. An adapter says which it keeps, and how, in
`info().guarantees`, and the controller holds the spec to it. Each of `readOnly`,
`budgetUsd`, `maxTurns`, `deadline` and `workspaceConfinement` is one of:

| Level | Meaning |
|---|---|
| `harness` | The executor prevents the breach: a denied tool, a flag the agent process stops at, a kill at the deadline. |
| `sweep` | The adapter detects the breach after the task, undoes it where it can, and reports it in `violations`, so the task exits `failed`. For `budgetUsd`, spend is reported and compared at collect. |
| `none` | Nothing enforces it. |

`cancel` is a boolean: whether `cancel()` really stops a task.

Declare what the code does. The controller cannot tell a declaration from an
implementation, so a level stronger than the code is the one lie that gets through. The
declarations of the shipped adapters live in `src/adapters/declared.ts`, which the loader
reads too, so `percheron validate` can refuse a spec without building anything:

| Adapter | readOnly | budgetUsd | maxTurns | deadline | cancel | confinement |
|---|---|---|---|---|---|---|
| `local-subagent` | harness¹ | harness | harness | harness | yes | sweep² |
| `sandbox` | harness¹ | harness | harness | harness | yes | harness |
| `t3` | sweep | none | none | sweep³ | no | sweep² |

1. `none` when the spec's `readOnlyTools` adds a write-capable tool. A read-only step on
   such a role is refused, since `readOnly` cannot be accepted as `none`.
2. Deny rules prevent most stray writes, but not a script or a build tool, so the guarantee
   rests on the sweep. `none` with `confine: false`. (`t3` has the sweep and no deny rules.)
3. The controller's sweep: the `t3` CLI cannot stop a thread.

What `t3`'s read-only sweep does not reach, for anyone building on it or writing a sweep of
their own (the git work is `src/adapters/workspace-sweep.ts`):

- **Gitignored paths.** The sweep compares `git status`, which does not list ignored
  paths, so a write to one is neither seen nor undone.
- **Writes after the next writer starts.** A snapshot is only good until a writing step
  starts in the same worktree: swept later, it would undo that step's work. So when a
  writing task is dispatched on a node, `t3` sweeps every uncollected read-only task there
  and drops its snapshot. A reviewer the controller abandoned and that is still running
  (there is no stop command) can write after that point, into the implementer's turn, and
  that is not caught. An adapter that can cancel does not have this gap.
- **Writes by an earlier writer.** The other side of the same rule: a snapshot taken
  while an earlier writing turn is still running would blame its later commits on the
  reviewer. `t3` defers a read-only step (no snapshot, no relay, `queued`) until every
  writing turn on the node has ended, judged by its run on the thread and not by whether
  its task was collected: a writer collected as `blocked` goes on once it is answered.
- **One baseline per workspace, not per task.** Read-only tasks that overlap in one
  workspace must share a snapshot. With one each, the second records the first one's
  write as its baseline and puts it back after the first is swept.
- **A brief swapped and restored.** The relaying agent has the run of the machine. The
  brief's hash is checked when the child is first seen and when it finishes; a swap and
  restore in between is not detectable.
- **Another adapter's workspace.** Each adapter provisions its own workspace for a node,
  and check steps run on the adapter bound to the pipeline's first agent or judge step
  (not on whichever was registered first). Mixing `t3` with another adapter
  (a `t3` implementer, a `local-subagent` reviewer) would have the reviewer read a
  worktree the implementer never wrote to, so the spec loader refuses a pipeline whose
  agent and judge steps bind `t3` together with anything else.

The sweep restores the index as well as the files (`git write-tree` at the snapshot,
`git read-tree` at the sweep), so a `git add` is caught where no file changed. It records
each dirty path's type and mode with `lstat`, removes what it finds before recreating it,
and refuses to write under a parent that is a symbolic link, so a restore cannot be led
out of the worktree. It reads HEAD back before it says the workspace is restored.

What T3 would need for each to reach `harness`: a read-only runtime mode, which T3 does
not have (its narrow modes pause for approval), passable to a delegated child (read-only);
budget and turn caps, and spend in `thread show --json` (budgetUsd, maxTurns); and a
`thread stop` on the CLI (cancel, deadline; the server has an interrupt the CLI does not
expose). One more would remove a sweep `t3` adds of its own: a `--parent <thread>` on
`thread start`, so the controller could create a slice's verification subagent itself
instead of having the slice agent relay it and checking the relay afterwards.

How a spec is held to these is in the spec reference, under
[Guarantees](spec-reference.md#guarantees).

### An adapter a replay can run on

`percheron replay` runs a recorded dispatch again in a workspace that is not its node's
own, and under several bindings it compares adapters and models on the same work (see
[operations](operations.md#running-a-dispatch-again)). A binding is an adapter, with the
settings its `adapters.<id>` block gives it, and the model it is asked for. Replay
refuses an adapter unless its `info()` declares `detachedWorkspaces: true`. Declare it
only when every line here is true of the code:

| What replay does | What the adapter must do |
|---|---|
| `provisionWorkspace("replay-<node>-<id>", { branch: "replay/<node>-<id>", base: <commit SHA> })` | Take a key that is no node of the engagement and a full commit SHA as the base, and give a new workspace on a new branch standing at exactly that commit. Replay reads `git rev-parse HEAD` there and refuses the run if it differs. One workspace per key: several replays of the same node exist side by side. |
| `exec(ws, ["git", "apply", ..., <file>])`, `exec(ws, ["git", ...])`, then each check command | Run commands in that workspace before any task has run there. The patch is a file the controller wrote, named by its absolute path on the controller's machine, so the workspace must be able to read that path. `git` must be there. |
| `createTask(request)` with `request.workspace` the replay's and `request.context.key` the node's | Run the agent in `request.workspace`. The node's key stays in the context because the contract and the briefs speak of the node; an adapter that finds the workspace from `context.key` runs the agent in the node's own workspace and not the replay's. The contract (`request.contractRef`) and the briefs are the controller's paths, as in any dispatch. |
| `request.model` differs from one task to the next | Honour it per task. It is in the adapter's own words: whatever the adapter hands its harness as the model. With no model named the adapter uses its default. |
| `request.limits`, copied from the case | Keep them at the level `guarantees` declares. Under `replay --max-usd` the adapter must declare `budgetUsd: "harness"`, that is, stop a task at its dollar limit: the ceiling over a comparison is built from task limits, and replay refuses a ceiling for an adapter that only checks the limit afterwards or not at all. |
| `status(ref)` until `exited` | Report `spend.usd`, `spend.wallClockMs` and `turns` when the harness gives them, and leave out the ones it does not. A missing figure is printed as "not reported"; a `0` is printed as a zero. A figure that is not a finite number, zero or more, is read as missing, and under a ceiling a run with no spend figure is counted at its task limit. |
| `releaseWorkspace(ws)` | Remove that workspace and no other, and leave its branch. |

The adapter must also be one `run.ts` can build from its `adapters.<id>` block without a
role bound to it: `replay --binding <id>/<model>` builds it besides the roles' own.

`local-subagent` declares it. The others do not, and this is why:

- `sandbox` names a node's sandbox after `request.context.key`, so a replay's task would
  run in the node's own sandbox. Its `exec` runs inside the sandbox, which cannot read the
  patch file on the controller's disk. And it clones from the remote, so the commit a case
  stood at is there only if it was pushed.
- `t3` has no workspace until the node's first writing step has run: `provisionWorkspace`
  records a slice and returns no location. There is nowhere to apply the patch or to check
  the commit, the thread is the node's, and T3 reports no spend.

### A sandbox provider

The `sandbox` adapter does not know what a sandbox is. It talks to a `SandboxDriver`:

| Method | What it must do |
|---|---|
| `ensure(name, {image})` | Make sure a sandbox with this name exists and is running. Calling it twice changes nothing. |
| `exec(name, argv, {cwd, env, stdin, timeoutMs})` | Run a command in the sandbox and return exit code, stdout and stderr. `env` applies to this command only. |
| `remove(name)` | Destroy the sandbox. |

Cloning, starting the agent detached, reading its result, copying evidence out, killing it
at the deadline and pushing the branch are all built from `exec`. A driver for a hosted
provider is those three methods over the provider's API. `DockerDriver` is the reference.

A driver should give each sandbox an init process, or collect its own orphans: the adapter
kills an agent that passes its deadline, and a killed process nobody collects stays in the
process table.

## Observer

An observer turns an external fact into a gate verdict. It is the reason human gates cost
nothing while they wait: the controller asks the observer once per poll, and the observer
looks at the world.

| Method | What it must do |
|---|---|
| `check(acceptance)` | Given the candidate ref, the accepted verdicts and an evidence reference, return whether the gate is satisfied and the evidence that shows it. |

Two observers ship.

- `git-merged` runs `git merge-base --is-ancestor <branch> main` in the repository root.
  It needs a checkout, and it does not see a squash merge.
- `pr-merged` reads a fact. It asks a `FactSource` for everything recorded about the
  candidate and clears the gate when one of the accepted verdicts is among them. It needs
  no checkout and no forge credential.

`acceptance.notBefore` is the time the node began its work. An observer that finds its
candidate by a name that can be used again, such as a branch, must ignore anything older.

### Facts and translators

A fact is a `fact-observed` event: a subject, what happened to it, and a pin to the
delivery that said so. Facts belong to no engagement. They are kept by the ledger service
and read through the `FactSource` contract, which has one method, `facts(subject)`.

Facts are written by translators, which live in the service (`server/`), one per outside
system. A translator implements `WebhookTranslator`:

| Member | What it must do |
|---|---|
| `system` | The path segment. Deliveries arrive at `/v1/webhooks/<system>`. |
| `configured` | False until the operator has supplied the system's secret. An unconfigured system refuses every delivery. |
| `verify(headers, body)` | Prove the sender from the raw body, with a constant-time comparison. |
| `deliveryId(headers)` | The sender's own id for the delivery, the same on a retry. The store refuses a second copy. |
| `translate(...)` | Return the facts in the delivery, or none. Copy typed, bounded fields only. |

Two rules for a translator. It never copies free text a stranger could have written, such
as a title or a comment, because a fact may end up in front of an agent. And it builds
links from validated parts instead of copying a URL out of the payload. `GithubTranslator`
is the reference: it reports a pull request closed, merged or not.

A new forge is one translator in the service and, if its pull request links look
different, a few lines in the observer that turn a candidate into a subject.

## Ledger

The ledger holds pipeline state and the append-only event log. The shipped implementation
is one JSON file.

| Method | What it must do |
|---|---|
| `load()` | Return every node's pipeline state, every event, and a `position`: an opaque marker of where the log stood. |
| `append(event, condition?)` | Add one event. Return the new position, or a conflict. |
| `setNodeState(state, condition?)` | Replace one node's pipeline state. Same return. |

A condition is `{ nodeKey, after }`, where `after` is a position from `load` or an earlier
write. The write must be refused, with nothing changed, if anything was written about that
node after that position. A refusal is a normal result: the caller loads again, decides
again and retries. A write with no condition is never refused; the caller is asserting it
is the only writer.

This is what allows a second writer. The controller still writes without
conditions and expects to be alone, which is why `reopen`, `reject` and `rule` are run with
it stopped. The file ledger serialises writes inside one process and replaces the file by
rename, but it does not lock the file between processes. A shared deployment needs a store
whose conditional append is atomic.

Two ledgers ship. `FileLedger` is the JSON file. `RemoteLedger` speaks HTTP to the service
in `server/`, which keeps the same contract on a DCB event store: every event is tagged
with its engagement and node, and a condition becomes the store's append condition on the
node's tag. To back the ledger with another store, implement the three methods; if its
conditional append is atomic across processes, pass `claims` to the controller and several
controllers can share an engagement.

An earlier engagement is read through `UpstreamSource`: its name, the two settings from the
spec's `upstream` entry, and a `load()` that returns its events, its node states and the
node keys in its plan now. The shipped host builds one from the earlier spec's file ledger
and provider. A host with a shared store can supply its own; the controller only calls
`load()`, once per tick, and never writes through it.

Two things changed on the adapter contract alongside this, both optional:

- `TaskRequest.inputs` carries the decisions handed to the task, by id and version. An
  adapter that keeps its own trace can store it. The readable form is already in the
  task's context.
- `WorkspaceRef.revision` and `WorkspaceRef.members` describe a workspace as commits in one
  or more repositories. Two adapters do not share a filesystem, so when a node's steps run
  on different adapters the pushed branch at `revision` is how the second reaches the
  first's work. Nothing sets these yet.

## What the controller promises the seams

- It calls `parseConfig` and `preflight` once at plan time and refuses to run on a blocking
  issue.
- It never caches the graph as authority. Each tick re-derives readiness for nodes that
  might start.
- It dispatches with an idempotency key of engagement, node, step, generation and round, so
  a crash and restart hands back the same task.
- It writes the provider's business state only at the five moments the spec declares.
- It keeps its own pipeline state in its own ledger and never asks a seam to remember
  anything for it.
- It checks every guarantee the spec depends on against each adapter's declaration before
  it dispatches anything, and refuses the spec on one the adapter does not keep.
- It never calls `cancel()` on an adapter that declares it cannot cancel. A task it would
  have cancelled, or that a cancel failed to stop, is marked abandoned on the ledger
  (`abandoned`); it is polled until it exits, and its result is recorded
  (`abandoned-exited`), counted against the node's spend, and never routed. A task the
  adapter can no longer report on is not polled forever: when `status()` throws
  `unknown task` (its record is gone), or has thrown on every poll for a day, the entry is
  dropped and recorded as an `abandoned-exited` with exit `failed` and an `abandoned-lost`
  violation. So an adapter's `status()` should say `unknown task` for an id it has no
  record of, as the shipped ones do.
- Where an adapter's `deadline` is below `harness`, it keeps the deadline itself: a task
  still running past it is routed `failed` with a `timeout` violation, and stopped or
  abandoned as above. A task found finished is taken as finished, even if it is polled
  late. An abandoned task may still be writing in the node's workspace while the retry
  runs there; the controller cannot prevent that, and says so in its log.
