# The formal model

The controller is a state machine with no model in it, so what it may and may not do can
be written down exactly and checked by a machine. `model/` holds that description, in
[TLA+](https://lamport.azurewebsites.net/tla/tla.html), and a script that runs the TLC
model checker over it.

It is used two ways:

- **To check the design.** TLC tries every order of events the model allows, in a small
  setting, and reports any state that breaks a stated property, with the run of events
  that led there.
- **To check what really happened.** `percheron trace` turns a recorded ledger into the
  model's events, and TLC reads the ledger one event at a time. If the controller wrote an
  event the model does not allow, TLC stops at it.

The second use is what ties the model to the code. A model checked only against itself
proves nothing about the program.

## Running it

```
model/check.sh claims                      # the claims protocol
model/check.sh claims-limits               # the same protocol where it is known to fail
model/check.sh node                        # the node model, for a small pipeline
model/check.sh node-limits                 # the node model with one rule taken out, five times
model/check.sh trace <engagement.yaml>     # a recorded ledger against the node model
model/check.sh trace <engagement.yaml> <ledger.json>   # that ledger file, under the spec's pipeline
model/check.sh fixtures                    # the ledgers kept in model/fixtures, each against its verdict
```

It needs Java 11 or later. `trace` and `fixtures` also need a built percheron
(`npm run build`). The first run downloads TLC 1.7.4 to `~/.cache/percheron-tla` and checks
its hash. Where downloads from GitHub are not allowed, set `TLA_JAR` to a `tla2tools.jar`
you already have.

These checks are not part of `npm test`, because they need Java. CI runs all of them but
`trace` on every pull request and every push to `main` (`.github/workflows/model.yml`), and
again on the tagged commit before a release is staged. `trace` on an engagement's own
ledger is run by hand: a ledger of two thousand events takes a few seconds.

A run counts as holding only when TLC says no error was found. Each property also has a
run it is known to fail in, and that run counts only when it ends on that property by
name, so a property that was emptied, which would hold for the wrong reason, is caught:

- `claims-limits` has a setting for each of `OneWriter`, `NoStaleWrite` and
  `HolderIsNamed`.
- `node-limits` takes one rule out of the node model at a time and checks the property
  that rests on it: the `maxRounds` guard for `BoundedRounds`, the `maxHops` guard for
  `BoundedHops`, "a step with a task out is not dispatched again" for `BoundedWork` and
  `ComesToRest`, and a pipeline that routes from a check straight to the irreversible
  step for `IrreversibleBehindGate`. If the rule is no longer in the model as the script
  knows it, the run fails and says so.
- `node` has a run in which `ConcurrencyBound` fails (see "What it found").

## The claims model

`model/Claims.tla` describes how controllers that share an engagement keep off each
other's nodes (see "More than one controller" in [Operations](operations.md)). It models
one node, any number of controllers, and three things the protocol does not control:

| Parameter | What it is |
|---|---|
| `Stall` | How long a controller may take between reading its clock and finishing the write that reading allowed. |
| `Skew` | How far apart two controllers' clocks may be. |
| `Fenced` | Whether a node's state is written on condition that the writer's claim is still the last. It is not, today. |

What it claims:

| Property | In words |
|---|---|
| `OneWriter` | Two controllers are never both about to write the same node. |
| `NoStaleWrite` | No controller writes a node after another has claimed it. |
| `HolderIsNamed` | A controller that believes it holds a node is the one the ledger names. |

**Result.** All three hold when `Stall + Skew` is at most half a claim's life, and fail
beyond it. With the default claim of one minute, that is 30 seconds for a stalled
controller and clock difference together. Checked with two and three controllers and
claims of 4 and 6 time units.

`claims-limits` shows the failures, and one thing that is not built: with fenced writes,
`NoStaleWrite` holds at any stall.

## The node model

`model/Node.tla` describes what the controller may do to a node, as the events it writes
to the ledger. The pipeline is a parameter: its steps, their kinds, where each exit
routes, and the guards. Each action is one ledger event.

What it claims:

| Property | In words |
|---|---|
| `BoundedRounds` | No loop-back edge is taken more than `maxRounds` times in a generation; the pass that would exceed it escalates. |
| `BoundedHops` | No more than `maxHops` steps are entered in a generation. |
| `BoundedWork` | So a generation dispatches at most `maxHops` times the widest parallel group. |
| `ComesToRest` | The controller cannot keep itself busy. Left alone, a node is done, escalated or parked within a fixed number of events. |
| `IrreversibleBehindGate` | An irreversible step is reached only from a cleared gate, or by a retry of that same step. |

The model also refuses events outright, which is how a ledger fails to conform: a task
dispatched for a node that is done, an exit with no dispatch before it, a gate cleared
that the node is not parked at, a node started before its dependencies were done, a retry
that would pass a gate, a gate refused by the controller where the spec does not let a
fact refuse it.

**A gate refused.** A node parked at a gate takes the gate's `failed` route when the work
is refused there. A person may refuse at any gate. The controller may too, on what the
forge reported, but only at a gate in `Refusable`: the gates whose spec sets
`acceptance.failedOn`. So a spec that does not ask for it cannot have a node sent back
from a gate by anything but a person, and a ledger that shows otherwise does not conform.
The route is an ordinary loop-back: `BoundedRounds` holds along it. A refusal by a fact is
the world acting, as a merge is, so it is not among the events `ComesToRest` counts. What
the model does not say is that each refusal needs a new fact; the code ensures that, and
`maxRounds` bounds the loop whether or not it does.

`model/check.sh node` checks these for one pipeline (an agent, a check, two agents
together, a gate, an irreversible check) with one node sent back up to twice, and with two
nodes where the second waits on the first.

## Reading a ledger against it

```
$ model/check.sh trace percheron/settle-rest.yaml
settle-rest: 391 event(s) about 57 node(s) on their way through settle -> check -> rulings
conforms: all 391 events are ones the model allows, and its properties held at each
```

When it does not conform, the script names the event, the model's state for that node,
and the events about the node before it:

```
DOES NOT CONFORM: the model does not allow ledger event 2348 (...): gate-cleared my-node at sign-off
  the events about my-node before it:
    ledger event 2281 (...): gate-parked my-node at sign-off
    ledger event 2296 (...): gate-cleared my-node at sign-off
```

That means one of two things: the controller did something it should not, or the model is
wrong about what it may do. Both are worth knowing, and the second is fixed in
`model/Node.tla`, in one place.

### Ledgers kept as fixtures

`model/fixtures` holds ledgers and, in `expected`, the verdict each has to get.
`model/check.sh fixtures` reads them all, each under the `engagement.yaml` in its own
directory, and fails if a verdict moved or a ledger has no line in `expected`.

- Eight small ledgers written by hand for the pipeline `check.sh node` explores. Two are
  ledgers the model allows. Six are refused, one for each way listed above, and each has
  to be refused at the event `expected` names.
- One written by the controller, in `exercise-2027-01/`: the ledger of a real engagement
  of two nodes, each sent back once, through an agent, two checks, two reviewers together
  and a gate. It is cut down to what the trace reads, and it has to conform.
- One more written by the controller, in `forge-refusal/`: one node at a gate that sets
  `failedOn`, refused twice by the controller on signed deliveries (a failed check, then
  a review that asks for changes) and cleared by a merge. The agent was a script and the
  deliveries were signed by hand; the controller, the adapter, the service and the store
  were the real ones. It has to conform.

This is the mechanical link between the model and the code: the ledgers reach the model
through `percheron trace`, so a change to what the trace makes of an event, or to what the
model allows, shows as a fixture that no longer gets its verdict. The recorded run shows
that the controller, as it was on the day of that run, wrote only what the model allows
on one ordinary path. It does not show that today's controller does: that takes a new
run, and `model/check.sh trace` on its ledger.

`percheron trace <spec> --ledger <file>` reads that file ledger under the spec's pipeline,
in place of the engagement's own. It loads the spec and the file and nothing else, so it
serves for a copy of a ledger as well as for a fixture.

`percheron trace <spec> --json` prints the events as the model reads them. Decisions,
rulings, findings and claims are not part of the node model and are left out.

## What it found

Written when the model was first run, January 2027.

1. **A release could hide another controller's claim.** A controller that stops gives its
   nodes back by writing a claim that ends now. That write carried no condition. If it
   arrived after the claim had lapsed and another controller had taken the node, it
   landed on top of the other's live claim, and a third controller would then take a node
   that was held. TLC found it with a stall of one time unit. The release is now written
   only over the controller's own claim, on condition that nothing was written about the
   node since (`Controller.releaseClaims`).
2. **`maxConcurrent` bounds starts, not live nodes.** A node that starts, or is put back
   by `retry`, waits for a place. A node that leaves a gate does not: it goes on to the
   next step whatever the count. `check.sh node` shows the run of events. The documents
   now say what the code does.
3. **A sign-off was lost in a real ledger.** One recorded ledger has a gate cleared twice
   in a row, fifteen minutes apart. The first `percheron accept` was given while a
   controller was running. The file ledger is read, changed and written back whole by
   each process, with nothing to keep two processes apart, so the controller's next write
   put the node back at the gate. "Run these with the controller stopped" was in the
   documents and nothing enforced it. A ledger in a file now has a lock
   (`src/controller/ledger-lock.ts`): whoever writes takes it in one step and keeps it
   until the process ends, so a command cannot write during a run and a run cannot start
   during a command. With a remote ledger the commands look at who is at work
   (`controllerAtWork` in `src/pidfile.ts`) and refuse; that is a look and then a write,
   and the ledger's conditional writes are what keep writers apart there. The lock is
   tested with real processes and is not part of either model.

Three other recorded ledgers, of 13, 36 and 391 events, conform in full.

## What it does not cover

- **Decisions.** Overrules, the reruns they cause, and precedent crossing between
  engagements are not modelled.
- **Why a node escalated.** Budgets, timeouts, the no-progress guard and abandoned tasks
  are not modelled. The model lets a live node escalate at any time instead, since
  stopping for a person is always safe. So it cannot show that a node escalated when it
  should not have.
- **When a node started.** The controller writes nothing when a node starts, so the model
  cannot ask that a place was free at that moment. It asks that one was free at some
  moment while the node waited.
- **A pipeline changed part-way.** The ledger records that the pipeline changed, not the
  routes it had before. The trace begins at the last change, and nodes in flight then are
  not followed until they are sent back to the beginning.
- **Small settings.** TLC checks every state of a small case: two or three controllers,
  one or two nodes. That finds most design errors and proves nothing about large cases.
- **The link to the code is by hand, and by trace.** Nothing generates the model from the
  controller or the controller from the model. A change to `Controller.route`,
  `enterStep`, `claim` or the operator commands needs the same change in the model, and a
  recorded ledger that stops conforming is how a missed one shows. The fixtures in
  `model/fixtures` catch a change to the model or to the trace. They are recorded, so they
  do not catch a change to the controller: a ledger the changed controller writes does.
