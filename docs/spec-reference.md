# Spec reference

`engagement.yaml` is the one file you write. This page lists every key the loader accepts
and the rule it applies. The loader is strict: an unknown key anywhere is an error that
names its path, and a key the controller does not implement is refused rather than carried.
Every error comes with the action that fixes it.

Validate with `percheron validate <file>`. Exit 0 is valid, 1 is errors, 2 is a usage
mistake. Warnings are printed but do not fail validation. `--json` prints the report as a
document.

Relative paths resolve against the directory the spec file is in.

## Top level

| Key | Required | Rule |
|---|---|---|
| `specVersion` | yes | A quoted string `"<major>.<minor>"`. The major must be one this loader supports, today `0`. |
| `engagement` | yes | See below |
| `work` | yes | See below |
| `tools` | no | A mapping of tool id to version range or nested mapping. Carried for your CI; the controller does not check it. |
| `policy` | no | See below |
| `scheduling` | no | See below |
| `decisions` | no | See below |
| `findings` | no | See below |
| `symbols` | no | See below |
| `upstream` | no | See below |
| `ledger` | no | See below |
| `notify` | no | See below |
| `roles` | yes | See below |
| `adapters` | no | A mapping of adapter id to its config. When present, every adapter a role names must appear here. |
| `observers` | no | A mapping of observer id to its config. See below |
| `pipeline` | yes | See below |

## engagement

| Key | Required | Rule |
|---|---|---|
| `name` | yes | A slug: letters, digits, `.`, `_`, `-`, starting with a letter or digit. Part of the ledger file name and every idempotency key. |
| `mode` | no | `build` or `investigate`. Informational in 0.0.x. |
| `goalSpec` | no | Path to a committed file. Injected first into every agent step's reading list. |
| `briefing` | no | Path to a committed file. Injected second. |

## work

| Key | Required | Rule |
|---|---|---|
| `provider` | yes | A registered provider id. Only `em` exists. |
| `config` | yes | A mapping the provider parses itself. See the em block below. |
| `transitions` | no | A mapping of the five controller moments to the provider's own state names. Keys: `onDispatch`, `onGateParked`, `onGateCleared`, `onEscalate`, `onReopen`. Values must be strings. For em the usual values are `building`, `awaiting-merge`, `merged`, `held`, `planned`. `onEscalate` without `onReopen` is a warning: em holds a `held` node, so a node put back with `percheron reopen` would never start again. |

### work.config for the em provider

| Key | Required | Rule |
|---|---|---|
| `model` | yes | Path to the `.em` model file. Resolved from the spec's directory at run time. The slice document, the constitution and the engagement's context documents are handed to agents as paths from the repository root, which is where an agent's workspace starts. |
| `engagement` | yes | The em engagement slug. It must already exist. |
| `code` | no | Path to the code repository for em's foundation check. Omitted means the foundation is not checked. |
| `emBin` | no | The em binary. Default `em` on `PATH`. |
| `branchPrefix` | no | A branch name fragment such as `percheron/`. Nodes then build on `<prefix><key>` instead of em's `impl/<key>`. Letters, digits, `.`, `_`, `-`, `/` only. |
| `base` | no | The branch every node is cut from and merged into. Default: em's own, which is always `main`. Name a feature branch here to keep the slices off `main` until the whole feature is merged. A repository whose default branch is not `main` (`master`, say) must name it here: em does not look, and a node cannot be cut from a branch that does not exist. |

Each node's group is the storyline its slice is declared in, read from `em export`. A slice
declared outside any storyline has none.

### work.config for the workplan provider

Use this provider when no domain tool describes the work. The graph comes from a plain YAML
file that a person maintains.

| Key | Required | Rule |
|---|---|---|
| `file` | yes | Path to the plan file, relative to the spec's directory. |

The plan file:

```yaml
workplanVersion: "0.1"
defaults:
  base: main                 # branch every node is cut from
  branchPrefix: shape/       # a node works on <branchPrefix><key>
  briefs: [constitution.md]  # read first by every node's agents
nodes:
  - key: network
    title: Network and firewall
    briefs: [stacks/network/README.md]
  - key: database
    dependsOn: [network]
    facts: { stateful: "true" }
    hold: waiting on the account    # remove the line to release the node
```

| Node key | Required | Rule |
|---|---|---|
| `key` | yes | A slug, unique in the plan. |
| `title` | no | Shown to the agent and in logs. |
| `dependsOn` | no | Keys of nodes that must finish first. An unknown key or a cycle is refused before anything runs. |
| `briefs` | no | Files the node's agents read first, after `defaults.briefs`. Write them as the agent's workspace sees them, relative to the repository root. |
| `facts` | no | A mapping of names to strings, handed to the agent as facts. |
| `branch`, `base` | no | Override the defaults for this node. |
| `hold` | no | A reason the node must not start. |
| `group` | no | The larger piece of work the node is part of. `percheron report` adds its measures up by it. It gates and orders nothing. |

The provider records the business states named under `transitions` in
`<plan file>.state.json`, beside the plan. Two state names mean something to the controller
when it starts from an empty ledger: a node recorded as `merged` is treated as done, and one
recorded as `awaiting-merge` goes back to its gate. Name your gate-cleared state `merged` if
finished nodes should stay finished.

## policy

| Key | Required | Rule |
|---|---|---|
| `ratifiers` | no | A list of handles: who may clear human gates. Recorded, not enforced. |
| `mergeAuthority` | no | Only `human` is implemented. |
| `exceptionRouting` | no | Only `human_only` is implemented. |
| `budgets.perNode.usd` | no | Non-negative number. Checked at dispatch; remaining headroom travels with the task as its dollar cap, so it needs `budgetUsd` from each agent role's adapter (see [Guarantees](#guarantees)). |
| `budgets.perNode.dispatchFloorUsd` | no | Non-negative number. Headroom at or below it counts as exhausted. |
| `budgets.perTask.usd` | no | Non-negative number. Enforced by the adapter; needs `budgetUsd`. |
| `budgets.perTask.maxTurns` | no | Positive integer. Enforced by the adapter; needs `maxTurns`. |
| `budgets.perTask.wallClock` | no | A duration: `90s`, `15m`, `2h`, or milliseconds as a number. A deadline: the adapter stops the task, or, if it cannot, the controller fails it with `timeout` and ignores what it produces later. Needs `deadline`. |
| `budgets.total` | no | Accepted with a warning. Not enforced. |

## scheduling

| Key | Required | Rule |
|---|---|---|
| `dispatchWhen` | no | Only `upstreamsMerged && ready` is implemented. |
| `maxConcurrent` | no | Positive integer. Default 4. A node starts only while fewer than this many are live and unparked. A node leaving a gate does not wait for a place. |
| `levels` | no | Only `orderingHintOnly`. Levels never gate dispatch. |
| `holdWhen` | no | When to stop starting new nodes because several have stopped on what is likely one question. `escalatedAtStep: N`: N nodes stand escalated at the same step. `unruledInClass: N`: N nodes have an unruled decision of the same class. N is 2 or more. Nodes under way finish, and a node a person reopened still starts. Absent: never held. |

## decisions

| Key | Required | Rule |
|---|---|---|
| `classes` | no | A non-empty list of slugs: the kinds of question an agent may record a decision under, for example `[naming, field-shape, invariant]`. A decision of any other class is refused and named in the ledger. Absent: any class is accepted. |

| `handover` | no | `direct` (default) or `upstream`. Besides its own node's decisions and any made engagement-wide, a task is handed the decisions of the nodes it depends on. `direct` stops at the nodes named in its dependencies. `upstream` goes all the way back, which grows quickly on a deep graph. |
| `fromGraph` | no | `standing` (default when `ledger.remote` is set) or `off`. With `standing`, a task is also handed the standing rules people ratified in other engagements, for the classes this engagement declares, read from the graph the ledger service keeps. See [operations](operations.md#standing-rules-from-other-engagements). |

Keep the list short and stable. Rates and precedent are counted per class, so a class that
changes meaning makes its history useless.

## findings

| Key | Required | Rule |
|---|---|---|
| `classes` | yes | A non-empty list of slugs: the kinds of finding a reviewing step may file, for example `[spec-fidelity, missing-part, test-honesty]`. |

With this block, every step that produces `findings` is handed the list as the fact
`findingClasses`, and each finding names one class in brackets after its severity:

```
- [major] [test-honesty] src/LoanTest.kt:40 against slices/my-loans.md:22: the test asserts only that nothing throws
```

The controller reads the file when the step exits and records each finding on the ledger:
severity, class, where it points, what it is held against, and the line of the file it is
on. The sentence is not recorded; it can quote the code under review, so it stays in the
file. A finding with no class, a class not on the list, or no citation is dropped, and the
ledger says which and why. Dropping changes no verdict: the step's exit still routes the
node.

Without this block findings are recorded all the same. A class is then optional and any
class is kept, and only a finding that cites nothing is dropped.

A class says what kind of defect a finding is, never how bad. Choose classes that each
point at one remedy, so that a class that keeps failing passes names the check or the
contract line that is missing. As with decision classes, keep the list short and stable:
`percheron findings` counts by class, and a class that changes meaning makes its history
useless.

## symbols

Records the code each finished node touched, by name. Off when absent.

```yaml
symbols:
  languages: [kotlin]
```

| Key | Required | Rule |
|---|---|---|
| `languages` | yes | A non-empty list. `kotlin` is the only language so far. |
| `max` | no | A whole number above zero: the most symbols recorded for one node. Default 300. The rest are counted in the event, not listed. |

When a node is done, the controller compares its branch with where it left its base, reads
each changed file of a listed language as it stands on the branch, and writes one
`symbols-touched` event naming the declarations whose own lines changed: classes, objects,
functions and properties. A changed function body is the function's change, not also its
class's. See [operations](operations.md#the-code-a-node-touched).

## ledger

| Key | Required | Rule |
|---|---|---|
| `remote` | yes | The `http` or `https` URL of a ledger service, for example `http://localhost:8090`. |

Leave `ledger` out to keep pipeline state and the event log in one JSON file in the
adapter's state directory. That is right for one controller on one machine.

Set `remote` to keep them in a shared store through the service in `server/`. Two things
change. Conditional writes are refused by the store, atomically, so writers in different
processes or on different machines can share the engagement. And the controller claims a
node on the ledger before it acts on it; see "More than one controller" in operations.

If the service asks for a token, put it in the environment variable
`PERCHERON_LEDGER_TOKEN` of every process that runs `percheron`. It is never written in a
spec.

The store behind the service is UmaDB, which is open source. It is one node keeping one
file, at version 0.x: read the limits in `server/README.md` before you depend on it.

## notify

| Key | Required | Rule |
|---|---|---|
| `webhook.urlEnv` | yes | The name of the environment variable that holds the webhook's URL, for example `PERCHERON_NOTIFY_URL`. |
| `webhook.format` | no | `json` (the default) or `slack`. |
| `on` | no | A list of `escalated` and `gate-parked`. Default: both. |

Leave `notify` out and a node that stops for a person is on the ledger, in the log and in
`percheron status`, and nowhere else. Set it and the controller sends one HTTP POST when a
node escalates or parks at a gate:

```yaml
notify:
  webhook:
    urlEnv: PERCHERON_NOTIFY_URL
    format: slack
```

The URL is a secret: whoever holds a Slack webhook URL can post to its channel. It is read
from the environment of the process that runs `percheron`, and is never written in a spec,
a log line or an error.

With `format: json` the body is the notice: `kind`, `engagement`, `node`, `title`, `step`,
`reason`, `pullRequest`, `evidence`, `next`, `at`, and `text`, the same thing as a few
lines to read. A field with nothing to say is left out. `evidence` is a path on the
machine that ran the node. With `format: slack` the body is `{ "text": ... }`, which is
what a Slack incoming webhook takes.

A notice is a courtesy, not a guarantee. It is sent once, by the controller that wrote the
stop to the ledger, after the ledger has it. A webhook that refuses, cannot be reached or
does not answer in 5 seconds is one line in the log, and the notice is not sent again. A
run is never held up or failed by it. Nothing is read back from the webhook.

## observers

A mapping of observer id to its config. An observer that is not listed runs on its
defaults. `git-merged`, `sign-off` and `decisions-ruled` take no config.

`pr-merged` reads facts that a ledger service recorded from signed GitHub deliveries:

| Key | Rule |
|---|---|
| `repo` | `owner/name`. Needed when the gate's candidate is a branch name. Not needed when the candidate is a pull request URL. |
| `facts` | The URL of the service that receives the deliveries. Default: `ledger.remote`. One of the two must be set. |

```yaml
ledger:
  remote: http://localhost:8090
observers:
  pr-merged:
    repo: acme/widgets
```

## upstream

A list of earlier engagements this one builds on, for work done in stages: model, then
shape, then ratify. Each entry is read from that engagement's own ledger. Nothing is
written to it.

| Key | Required | Rule |
|---|---|---|
| `spec` | yes | Path to the earlier engagement's spec file, relative to this spec. Its ledger is found the way `percheron run` finds it. |
| `decisions` | no | `same-node` (default) or `all`. Which of the earlier engagement's decisions a node here is handed. `same-node`: those made by the earlier node with the same key, and any made engagement-wide. `all`: every decision, for every node. Use `all` when one earlier node feeds every node here, such as a model that every slice is shaped from. |
| `wait` | no | `settled` (default) or `ruled`. What a node here waits for before it starts. `settled`: the earlier nodes it is handed decisions from are done or parked at a human gate. `ruled`: that, and every decision it would be handed has a ruling. |

```yaml
upstream:
  - spec: maintenance-model-2026-11.yaml
    decisions: all
  - spec: maintenance-shape-2026-11.yaml
    wait: ruled
```

What crosses, and what does not:

- Decisions that stand cross, with their rulings. A superseded decision does not, and
  neither does one made by a node that has left the earlier plan.
- Precedents cross: standing rules and cases.
- The chain is not followed. If the third stage needs the first stage's decisions, list
  the first stage as well.
- Only decisions and precedents are read. Briefs, branches and artifacts still reach this
  engagement the way the work plan names them.

## roles

A mapping of role name to binding. Every role an agent step names must be declared here.

| Key | Required | Rule |
|---|---|---|
| `adapter` | yes | A registered adapter id (`local-subagent`, `sandbox`, `t3`), and declared under `adapters` when that block exists. |
| `model` | no | A model name the adapter understands, such as `sonnet` or `opus`. Unbound means the adapter's default. |
| `independence.freshContext` | no | Boolean. Documents that each task is a fresh session, which is true for every adapter so far. |
| `independence.modelNot` | no | A list of role names. This role must not bind the same model as any of them. Checked statically; a warning if either model is unbound. |
| `independence.blindTo` | no | A list of step ids whose outputs are withheld from this role. Documents the default: agents never see each other's output. |
| `accept` | no | Guarantees this role's adapter keeps below the harness that the spec takes on knowingly: a mapping of `readOnly`, `budgetUsd`, `maxTurns`, `deadline` to `sweep` or `none`, the weakest level accepted. `readOnly` accepts `sweep` at most. See [Guarantees](#guarantees). |

### Guarantees

Each adapter declares how it keeps each guarantee: `harness` (the executor prevents the
breach), `sweep` (the breach is found after the task, undone where it can be, and the task
fails with the violation named) or `none`. The spec depends on a guarantee from a role when:

| Guarantee | The spec depends on it when |
|---|---|
| `readOnly` | an agent step bound to the role has `readOnly: true`, or a judge step runs under it |
| `budgetUsd` | `budgets.perTask.usd` or `budgets.perNode.usd` is set and the role runs an agent or judge step |
| `maxTurns` | `budgets.perTask.maxTurns` is set, likewise |
| `deadline` | `budgets.perTask.wallClock` is set, likewise |

Against what the role's adapter declares:

- `harness`: nothing to say.
- `sweep`: a warning, unless the role says `accept: { <guarantee>: sweep }`.
- `none`: an error. For `budgetUsd` and `maxTurns`, `accept: { <guarantee>: none }` states
  that the cap does not bind this role and clears it. `readOnly` cannot be accepted as
  `none`: bind a reviewer to an adapter that keeps it.

An adapter that cannot stop a task at its deadline is still given one: the controller
fails it with `timeout` when it is overdue. So the effective `deadline` is never below
`sweep`. Two more guarantees are reported but never required: `cancel` (whether the
adapter can stop a task; if not, the controller abandons a task it would have cancelled and
ignores its result) and workspace `confinement`.

`percheron validate` checks the adapters it knows from their config and prints, per role,
the effective guarantees, with a `*` on each the spec depends on:

```
guarantees per role (* = the spec depends on it):
  implementer → t3: readOnly sweep, budgetUsd* none [accepted: none], maxTurns none, deadline* sweep (controller) [accepted: sweep], cancel no, confinement sweep
  reviewer → t3: readOnly* sweep [accepted: sweep], budgetUsd* none [accepted: none], maxTurns none, deadline* sweep (controller) [accepted: sweep], cancel no, confinement sweep
```

`percheron run` checks again against the adapters as built, and refuses before any
dispatch.

## adapters

A mapping of adapter id to its config. Three adapters ship.

`local-subagent` runs each node in a git worktree on this machine:

| Key | Rule |
|---|---|
| `repoRoot` | Path to the git checkout worktrees are cut from. Default: the repository containing the spec. |
| `stateDir` | Where percheron writes everything. Default `<repoRoot>/.percheron`. Add it to `.gitignore`. |
| `claudeBin` | The Claude Code binary. Default `claude`. |
| `defaultModel` | Model for roles that bind none. |
| `maxConcurrentTasks` | Honest ceiling the adapter reports. Default 4. |
| `confine` | Boolean. Workspace confinement on or off. Default on. |
| `readOnlyTools` | Tool list for read-only tasks. Default `Read`, `Grep`, `Glob` and the git commands that only look: `git diff`, `git log`, `git show`, `git status`, `git merge-base`, `git rev-parse`, `git ls-files`, each as a prefix rule (`Bash(git diff:*)`). The adapter adds one write rule to it, `Edit(//<the task's artifacts dir>/**)`, so a reviewer can write its findings and nothing else. Any other write-capable tool here (`Write`, `Edit`, `Bash`, …, scoped or not) means the adapter no longer keeps `readOnly`, and a read-only step on it is refused. The sandbox adapter also checks: a read-only task that leaves the repository on another commit or with other uncommitted changes fails with `read-only-write`, and a repository that was clean is put back as it was. |
| `writeTools` | Tool list for writing tasks. Default `Read`, `Write`, `Edit`, `Bash`, `Grep`, `Glob`. |

`sandbox` gives each node its own sandbox. The repository is cloned inside it, the agent
runs inside it, and check commands run inside it:

| Key | Rule |
|---|---|
| `driver` | What a sandbox is. Only `docker` exists: a container on this machine. Default `docker`. |
| `image` | Required. The image a sandbox starts from. It needs git, a shell, the agent CLI and your project's toolchain. `examples/sandbox/Dockerfile` is a base. |
| `repo` | Required. The clone URL as seen from inside a sandbox. |
| `gitTokenEnv` | The name of an environment variable holding a token that can clone and push `repo`. Used only by the adapter's own git commands. |
| `agentEnv` | A list of environment variable names passed to the agent process and nothing else. This is where the agent's model credential goes. |
| `execEnv` | A list of environment variable names passed to check commands and nothing else. |
| `agentCommand` | The agent CLI inside the sandbox, as a list. Default `[claude]`. |
| `mounts` | Docker only. A list of `host:container[:ro]` bind mounts. A relative host path is relative to the spec. |
| `runArgs` | Docker only. Extra arguments for `docker run`, such as `["--memory", "4g"]`. |
| `keepWhenDone` | Boolean. Leave a node's sandbox running after the node is done. Default false: it is destroyed. An escalated node always keeps its sandbox. |
| `repoRoot` | The local checkout where merges are observed. Default: the repository containing the spec. No work happens there. |
| `stateDir` | Where evidence copied out of sandboxes is kept. Default `<repoRoot>/.percheron`. |
| `defaultModel`, `maxConcurrentTasks`, `readOnlyTools`, `writeTools` | As for `local-subagent`. |

No secret is written in a spec. The three `...Env` keys name variables of the process
running the controller; `percheron run` refuses to start if one is not set.

Three things work differently from the local adapter:

- **The agent commits and the adapter pushes.** After a writing task ends, the adapter
  pushes the node's branch with the token. The token is never in the agent's environment
  or in the repository's config.
- **The adapter opens the pull request.** When a node reaches a `pr-merged` gate whose
  `candidateRef` is `pr` and no pull request is recorded, the adapter opens one on GitHub
  from the node's branch into its base, with the same token, and the gate waits on it. So a
  pull request appearing means the work passed everything before the gate. The token needs
  pull request write access. If GitHub refuses, the node escalates; fix the cause and
  `percheron retry`.
- **The wall clock is enforced from outside.** The dollar and turn caps are flags on the
  agent CLI, checked by a process inside the sandbox. The timeout is checked by the adapter,
  which kills the agent and everything it started.
- **Files named by a path on this machine are carried in.** A role contract, a goal-spec or
  the decisions in force are copied into the sandbox when a task is started. Paths relative
  to the repository are left alone.

`t3` runs an engagement in [T3 Code](https://t3.codes), through the `t3` CLI against the
running T3 server, so the work can be watched and messaged where you work, on any provider
T3 has. The repository is one T3 project (titled with the engagement's name, or the
project you already have for it). Each node is one thread in it, titled
`<engagement> · <node>`:

- **The slice thread.** The node's first writing agent step starts it, in a T3 worktree on
  the branch and base the provider names. That worktree is the node's workspace; check
  steps run there, on this machine. Every later writing step (the next round, a retry, a
  reopen) is a message to the same thread, so the implementer keeps its context.
- **Verification as subagents.** A read-only step (a reviewer, a critic, a judge) is a
  subagent of the slice thread, the way T3 delegates: the slice agent is asked to
  `delegate_task` exactly the task percheron wrote, on the role's model, wait for it,
  settle it, and report the child. T3 gives the child its task and no history, so it
  starts fresh. Because the relay waits, T3 records the result as taken, and no unprompted
  turn wakes the slice agent in the worktree under review when the child ends. Settling
  the finished child, so T3 stops showing it as live work, is requested of the slice agent
  and not guaranteed: it is a tool call only an agent can make, percheron does not depend
  on it, and a child left unsettled is a matter of tidiness in T3, not of the result. The slice thread runs
  one turn at a time, so a parallel group's subagents run one after another, each one's
  deadline counted from its dispatch.
- **The delegation is checked.** Before a child's result counts, percheron confirms from T3
  that it is a subagent of this slice thread, created after the step was dispatched, on the
  role's provider and model, and that its first message is, character for character, what
  T3 writes for a `review` delegation of that task: `Act as the review sub-agent for this
  task.`, a blank line, and the task. Another role name, a bare task, words before or after
  it, or so much as a trailing tab is a mismatch. The brief file the task points at must
  be unchanged, both when the child is first seen and when it has finished. Anything else fails the step with `delegation-mismatch`, so the
  implementer cannot frame its own review. A relay that reports no child fails with
  `delegation-missing`.

Two consequences. A node's first agent step must be a writing step, because the
workspace exists only once the slice thread starts. And every writing role on a node runs
on the slice thread's model, because a message to a thread cannot change it; a writing role
bound to another model fails at dispatch with `model-mismatch`.

| Key | Rule |
|---|---|
| `repoRoot`, `stateDir`, `maxConcurrentTasks`, `confine` | As for `local-subagent`. `confine` turns the main-checkout sweep on or off; there are no deny rules in front of it. |
| `t3Bin` | The `t3` CLI. Default `t3`. |
| `baseDir` | A T3 data directory other than the default, passed as `--base-dir`. |
| `defaultModel` | Model for roles that bind none. Unset: the T3 project's default. |
| `models` | A mapping of alias to `<providerInstanceId>/<model>`, over the defaults `haiku`, `sonnet`, `opus`, `fable` → `claudeAgent/claude-…`. |
| `launchGraceMs` | How long a dispatch may have no run to follow before it is called lost. Default 120000. |

A role's `model` is either `<providerInstanceId>/<model>`, such as `codex/gpt-6.1-sol`, or
an alias from `models`. Any other bare name is taken as a `claudeAgent` model slug.

The T3 CLI can neither restrict a thread's tools, cap its spend or turns, nor stop it, and
T3 has no read-only mode, so this adapter keeps fewer guarantees, and a spec that binds it
says so with `accept`:

- **Read-only is a sweep.** The slice worktree's HEAD, status and dirty files are recorded
  when a read-only step is dispatched. Anything changed by the time it is collected, by the
  subagent or by the slice agent relaying it, is moved to `<stateDir>/quarantine/<task>/`
  (commits as `commits.patch`), the worktree is put back, and the step fails with
  `read-only-write`. A branch switch is put back by re-pointing HEAD; the branch that was
  switched to is left where it is, and a branch renamed or deleted during the step is
  made again at the commit it stood on. A file hidden from `git status` during the step
  (`assume-unchanged`, `skip-worktree`) is shown again first, so its edit is found; a file
  name is never read as a pattern; and nothing is kept in quarantine through a link. A path is put back as what it was (a file with
  its permission bits, or a symbolic link with its target) and never through a link:
  whatever stands there is removed first, and a path whose parent directory has become a
  link is not written at all. What could not be put back is named in the violation, which
  then says `workspace NOT fully restored`. Needs `accept: { readOnly: sweep }`.
- **Overlapping read-only steps share one baseline.** A parallel group's subagents share
  the worktree, so they share its snapshot: the first step to start takes it, the others
  join it, and each is swept against it when collected. A change is undone once and
  attributed to the first step collected, whose violation names the others. The baseline
  is released when the last of them is collected.
- **A review still uncollected when the next writing step starts is swept then.** A
  read-only task the controller gave up on (past its deadline, or its node sent back)
  cannot be stopped, and the node moves on. When the next writing step is dispatched on the
  node, every such task is swept at that moment: what its reviewer wrote so far is undone
  and reported as its `read-only-write` when it finally ends, and its snapshot is dropped,
  so collecting it late never touches the implementer's later commits.
- **A review behind a writer that is still running waits.** The reverse case: a writing
  turn the controller gave up on is still running when a read-only step is dispatched.
  A snapshot taken then would read that writer's later commit as the reviewer's and undo
  it. So the step is deferred: no snapshot, no relay, and it shows as queued until every
  earlier writing turn on the node has ended on the slice thread. Then the snapshot is
  taken and the relay sent. A writer that stopped on a question or approval (`blocked`)
  counts as running until its turn ends, since it goes on once it is answered. The
  review's deadline still counts from its dispatch: one still deferred past it fails with
  `timeout`, and its relay is never sent.
- **The index is restored too.** What was staged at dispatch is recorded (`git
  write-tree`) and put back, so a `git add` during a read-only step is caught even when
  no file on disk changed. If the index cannot be recorded (a merge conflict in the
  worktree), only the files are restored, and the violation says so.
- **No dollar or turn cap.** T3 reports no spend, so a task's `usd` is unknown and node
  budgets cannot see it. A spec with `budgets.perTask.usd`, `perNode.usd` or
  `perTask.maxTurns` needs `accept: { budgetUsd: none }` / `{ maxTurns: none }` on each
  `t3` role.
- **The deadline is the controller's.** An overdue task is failed with `timeout` and
  abandoned: the thread keeps running until it ends or you stop it in T3. A retry is a
  message to the slice thread, which T3 queues behind the running turn, so the two never
  work the worktree at once. Needs `accept: { deadline: sweep }`.
- **A thread with a question or approval open is `blocked`**, with the thread's link as the transcript.

Known limits:

- **An abandoned reviewer can write into the implementer's turn.** T3 has no stop command.
  A reviewer still running after the next writing step was dispatched is no longer swept
  (see above), so what it writes from then on lands in the worktree beside the
  implementer's work and is not told apart from it. The step's checks and the next review
  see the result; nothing attributes it. Stop the subagent in T3 if a review ran past its
  deadline and you want it gone.
- **Writes to gitignored paths are invisible to the read-only sweep.** The sweep reads
  `git status`, which does not list ignored paths (`node_modules/`, build output, a
  gitignored `.env`). A read-only step that writes there is neither caught nor undone.
- **A run behind another is collected late.** `thread show` reports a status for the
  thread, not for each run. A step whose turn has a later one queued behind it (a parallel
  group's members, the next round) counts as ended only once a later run has replied or
  the thread is idle, so its result can arrive a turn late. Its deadline still counts from
  its dispatch.
- **`t3` cannot be mixed with another adapter.** Each adapter provisions its own
  workspace for a node, and check steps run on the adapter of the pipeline's first agent
  step. A `t3` implementer with a `local-subagent` reviewer would have the reviewer read a different
  worktree from the one the implementer wrote. A spec whose agent and judge steps bind
  `t3` and any other adapter is refused, with an error at each role that is not on `t3`.
  Bind every such role to `t3`, or none.
- **A brief can be swapped and put back between the two checks.** The slice agent has
  full access to this machine. percheron checks the brief's hash when the child is first
  seen and again when it has finished; a change made after the first check and undone
  before the second passes both, and the child may have read something else. Nothing in
  T3's CLI lets percheron hand the child its brief directly.
- **Settling a child is requested, not guaranteed.** See above. A subagent can stay
  listed as live work in T3 after its step was collected.
- **Histories are read whole, up to 100000 messages.** `thread show` returns a thread's
  latest messages, and percheron asks for 100000. The check of a child's first message
  runs once, when the child is first seen, and its hash is kept on the task's record, so a
  child that grows past the window afterwards is unaffected. A child already past it when
  first seen has no first message to check and fails with `delegation-mismatch`.
- **Only this process serializes a node.** The sweeps, the deferral above and a writer's
  dispatch run one at a time per node inside one controller. Two controllers working the
  same node are kept apart by claims, not by the adapter.

Releasing a node removes its worktree. The slice thread and its subagents stay in the
project.

```yaml
adapters:
  t3: {}
roles:
  implementer: { adapter: t3, model: sonnet, accept: { budgetUsd: none, deadline: sweep } }
  reviewer:    { adapter: t3, model: codex/gpt-6.1-sol, accept: { readOnly: sweep, budgetUsd: none, deadline: sweep } }
```

## pipeline

| Key | Required | Rule |
|---|---|---|
| `entry` | yes | The id of the first step. |
| `exits` | no | If present, must be exactly `[done, handoff, blocked, failed]`. Declarative confirmation only. |
| `guards.maxRounds` | yes | Positive integer. Retries permitted per loop-back edge. |
| `guards.maxHops` | yes | Positive integer. Total step transitions in one traversal. |
| `guards.noProgress` | no | `escalate` (default) or `off`. With `escalate`, a node sent back to a writing step along the same loop-back edge twice, with no change to its workspace in between, escalates at the second pass instead of using up `maxRounds`. So does a node whose check fails twice in exactly the same way after a change that touched nothing the failure names. See [operations](operations.md#sent-back-with-nothing-changed). |
| `steps` | yes | A non-empty list. Ids are unique. `node-done` and `escalate` are route keywords and may not be step ids. |

Every step has `id`, `kind` and `on`. `on` maps each exit the kind can produce to a step
id, `node-done` or `escalate`. Routing on an exit the kind cannot produce is an error.
Routing to a step that comes earlier in the list, or to the same step, is a loop-back and
is bounded by `maxRounds`.

### kind: check

| Key | Required | Rule |
|---|---|---|
| `run` | yes | A non-empty list of commands. Each is an argv list, or a string split shell-style with no shell at run time. `{node.key}` is replaced at run time with the node's key, `{node.base}` with the commit the node's branch left its base at, and `{node.signedBy}` with the name given at the node's sign-off gate. `{config.<path>}` is replaced at load time from `work.config` and must resolve to a scalar. A value that names a file or directory beside the spec (it exists, and is written with a `/` or is a file) is replaced with its path from the repository root, because a check runs at the root of the node's workspace and not in the spec's directory; a file outside the repository is given absolutely. A slug or a branch name is left as written. Any other brace placeholder is an error. |
| `retryUnrelated` | no | A non-negative integer, default 0. When a command fails and every test it names as failing lies outside the node's diff, the command is run again, up to this many times, before the failure is routed. 1 is the usual value. |
| `irreversible` | no | Boolean. Mark a step whose commands cannot be taken back: applying a plan, running a migration, publishing a release. See the rules below. |
| `escalateOn` | no | A non-empty list of exit codes, each from 1 to 255. A command that exits with one of them says the failure is not the work's to fix. See below. |
| `on` | yes | Exits `done` and `failed`. All commands exit 0 means `done`. |

Commands run in the node's worktree, so paths are relative to it.

`escalateOn` is for the failures no rewrite of the work can cure: the session expired, a
tool is not installed, the pipeline's own script has no entry for something. Without it
such a failure takes `on.failed`, the agent is sent back with output it can do nothing
about, and the node reaches `maxRounds` having paid for every round. With it the node
escalates at once: `on.failed` is not taken, no round is spent, the command is not re-run,
and its output is filed as evidence but not kept as feedback for the agent. The escalation
names the command and its first lines of output. Fix the cause and run `percheron retry`,
which runs the step again and starts no agent task. The scripts in
`examples/infra-terraform/` use exit code 78 for this.

A command can also report numbers about the work. Each line of its standard output that
reads `MEASURE <name> <number>`, with a slug for the name, is recorded on the step's ledger
event, whether the command passed or failed. The step's verdict is still its exit codes
and nothing else: a measure routes nothing. `percheron report` lists what each step
measured, as `<step id>.<name>`, with the latest value from each node. A step records at
most 24 names. This is how a check is run as advisory: it exits 0, says what it found, and
the number is kept. `examples/mutation/probe.sh` is one.

A failing test is outside the diff when neither its package directory nor its class name
appears in any file the node changed against its base. A failure that names no test, or a
lint failure, is always the node's own and is never re-run.

An `irreversible` step is held to four rules, checked when the spec loads:

- The only steps that route to it are human gates that wait for an observed fact, such as
  `git-merged`. A `sign-off` or `decisions-ruled` gate is not enough by itself, and neither
  is another check.
- It is not the entry step.
- Its `failed` route is `escalate`. A person decides what happens after a change that
  stopped halfway.
- It has no `retryUnrelated`.

The controller never runs an irreversible step twice by itself. A person can, with
`percheron retry`, after a failure that stopped the step before it changed anything.

The loader cannot check the last rule, so the step's own commands must: act on something
made before the gate, and refuse anything else. The Terraform example saves a plan, puts
its hash in the pull request, and applies only a saved plan whose hash was merged.

Compare against `{node.base}`, not against a branch name. A branch moves when the work it
points at is redone, and a check that diffs against it then reports changes the node never
made. `{node.base}` stays where the node's branch started until the node merges its base
in. The controller's own diff for `retryUnrelated` is taken the same way.

### kind: agent

| Key | Required | Rule |
|---|---|---|
| `role` | yes | A role declared under `roles`. |
| `contract` | yes | Path to the role's contract file. A missing file is a warning. |
| `produces` | yes | A non-empty list from the closed registry: `pr`, `findings`, `evidenceMap`, `continuationNote`, `report`, `verdict`, `decision`, `brief`. The agent must write each as a file; a missing one demotes the exit to `failed`. A step that lists `decision` is also given the shipped `roles/decisions.md`, which says when to record a decision and the JSON list to write; a `decision` file that is not a JSON list fails the step. |
| `readOnly` | no | Boolean. The adapter denies writes, or on an adapter that keeps it by sweep, undoes them and fails the task with `read-only-write`. Use it for reviewers and critics. See [Guarantees](#guarantees). |
| `parallelWith` | no | A list of other agent step ids. Every member lists the others, and all members have an identical `on` map. The group is dispatched together and joins when all exit: `failed` if any failed, else `blocked` if any blocked, else `done`. |
| `on` | yes | Exits `done`, `handoff`, `blocked`, `failed`. |

### kind: human

| Key | Required | Rule |
|---|---|---|
| `gate.summary` | yes | One line telling the person what they are accepting. Printed when the node parks. |
| `gate.evidenceRef` | no | Path or URL to the evidence. |
| `acceptance.observer` | yes | `git-merged`: the candidate branch must become an ancestor of the node's base (`main` when the node names none), locally or on `origin` after a fetch. `pr-merged`: the forge has reported the candidate pull request merged, in a signed delivery the ledger service recorded; no checkout and no forge credential is needed, and a squash merge counts. `sign-off`: a named person clears the gate with `percheron accept`, and nothing else does. `decisions-ruled`: the gate clears when every decision the node made has a ruling. With the last two, leave out the candidate and the verdicts. |
| `acceptance.candidateRef` | yes, or `candidate` | Which harvested node ref is the candidate: `branch` or `pr`. `candidate: "{branch}"` is accepted and means the same. |
| `acceptance.verdicts` | yes | A non-empty list of verdicts that clear the gate, such as `[merged]`. |
| `acceptance.failedOn` | no | With `pr-merged` only. What the forge can report that refuses the work, so that the gate takes its `failed` route with nobody running `percheron reject`. `checks`: check runs only (what GitHub Actions and other apps report): a list of check run names, none repeated, or `all`. `statuses`: commit statuses only (what Jenkins and some hosted CI report): a list of status contexts, none repeated, or `all`. A check run's name is written exactly as the forge shows it, case included. A status context is compared without regard to case, as GitHub compares it (`ci/jenkins` and `CI/Jenkins` are one context), so a `statuses` list with two names that differ only in case is refused. The two are never read for each other: a status does not count for a name under `checks`, a check run does not count for a context under `statuses`, and within each kind the newest report under a name stands. So a commit status `build: success`, which any user who can write to the repository can set, does not override a failed check run `build`. With lists, nothing is decided until every named check run and every named status has reported on the head commit. With `all`, the first failure of that kind decides, and the other kind is not looked at unless its own key asks: `checks: all` alone is never refused by a status. An empty list, and a list with `all` in it, are refused, since they would count nothing. A ledger service older than this form marks no fact with its kind, and then nothing is counted and the gate stays parked. `reviews: changes-requested`: a review that asks for changes and has not been approved over or dismissed. At least one of the three. Absent, the gate waits for its verdict or for a person. See "A gate the forge can refuse" in operations. |
| `whenBaseMoves` | no | What a node parked here does when its base has moved. `recheck`: a check step id, or a list of them, run again in order once the base is merged into the node's branch; the node returns to this gate when they pass. `conflicts`: the writing agent step a node goes to when the merge conflicts, told which files; absent, it escalates. The base is merged on parking and each time another node of the engagement finishes. See "When the base moves under a parked node" in operations. |
| `on` | yes | Exits `done` and `failed`. `failed` runs when a human rejects the gate, or when what the forge reported refuses it under `failedOn`. Left out, a refusal escalates. |

A pipeline should have one human step that waits for an observed fact. With more than one,
a warning explains that provider adoption of an existing `awaiting-merge` state re-parks at
the first. Sign-off gates do not count, and they make no business transition.

Use `sign-off` for an act only a person can perform and no outside system records, such as
ratifying a document. The person's name is kept on the ledger as the gate's evidence, and a
check step after the gate can use it as `{node.signedBy}`:

```yaml
- id: sign-off
  kind: human
  gate: { summary: "Ratify this slice: it is ready to implement as written" }
  acceptance: { observer: sign-off }
  on: { done: ratify, failed: escalate }
- id: ratify
  kind: check
  run:
    - ["em", "slice", "ratify", "toolshed.em", "{node.key}", "--by", "{node.signedBy}", "--no-ref"]
  on: { done: node-done, failed: escalate }
```

A check that names `{node.signedBy}` fails if no sign-off has been recorded for the node.

Use `decisions-ruled` before a step that must not run on choices no person has looked at.
Rule on the node's decisions as usual. A confirm or an exception lets the gate clear on the
next tick. An overrule sends the node back to the start, as it always does, so the work is
redone before it reaches the gate again. A node that made no decisions passes straight
through.

### kind: judge

| Key | Required | Rule |
|---|---|---|
| `rubrics` | yes | A non-empty list of rubric ids. Each id names a file: `rubrics/<id>.md` beside the spec, or failing that the rubric percheron ships under the same name. Missing is a warning. |
| `role` | no | The role the judge task runs under, default `judge`. It must be bound under `roles`. |
| `contract` | no | Path to the judge's node contract. Default: the shipped `roles/judge.md`. |
| `advisory` | no | If present, must be `true`. Judges never route. |
| `on` | yes | Exit `done` only. |

A judge step dispatches one read-only task under its role with the rubric files added to the
end of its reading list. The task writes a `verdict` artifact: one JSON object with the
rubric id, one entry per criterion carrying an id and a score from 0 to 1, and an optional
summary. The controller parses it, records a `judged` event with the typed verdict, logs
`criteria met` and the mean, and takes `on.done`. A judge task that fails, writes nothing, or
writes something that is not a verdict is recorded as "no verdict" and the node still takes
`on.done`. The verdict reaches no agent step; it is evidence for the human at the gate.
