-------------------------------- MODULE Node --------------------------------
(***************************************************************************)
(* What the controller may do to the nodes of an engagement, as the        *)
(* sequence of events it writes to the ledger.                             *)
(*                                                                         *)
(* The pipeline is a parameter: its steps in order, what kind each is,     *)
(* where each exit routes, and the guards.  The state is what the          *)
(* controller keeps per node (NodePipelineState), cut down to what decides *)
(* the next event.  Each action is one ledger event.  What the code does   *)
(* between two events (entering a step, starting a node whose dependencies *)
(* are done) is folded into the event that follows it.                     *)
(*                                                                         *)
(* The model is used two ways.                                             *)
(*   NodeExplore.tla lets every event happen that the model allows, for a  *)
(*   small pipeline, and TLC checks the properties below in every state    *)
(*   that can be reached.                                                  *)
(*   NodeTrace.tla allows only the events of a recorded ledger, in order.  *)
(*   If the ledger holds an event the model does not allow, TLC stops      *)
(*   there: the controller did something this file says it cannot.         *)
(*                                                                         *)
(* The model is wider than the code in one place, on purpose: a live node  *)
(* may escalate at any time.  The code escalates for reasons the ledger    *)
(* does not always let a reader check (a budget, a timeout, no progress),  *)
(* and stopping for a person is always a safe thing to do.                 *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
    Nodes,          \* node keys
    Steps,          \* the pipeline's step ids, in the order the spec lists them
    Kind,           \* Kind[s]: "agent", "judge", "check" or "human"
    On,             \* On[s]: [done, handoff, blocked, failed |-> a step, "node-done" or "escalate"]
    Group,          \* Group[s]: the steps that run together when the node is at s (at least {s})
    Irreversible,   \* check steps whose commands cannot be taken back
    BaseMoves,      \* BaseMoves[s], for a gate with `whenBaseMoves`: [recheck |-> the checks run again,
                    \*   conflicts |-> the step a conflict is sent to, as a set]; both empty otherwise
    Refusable,      \* the gates an observed fact may refuse (`acceptance.failedOn`); at any other, only a person can
    Entry,          \* the first step
    MaxRounds,      \* guards.maxRounds: loop-backs allowed along one edge
    MaxHops,        \* guards.maxHops: steps entered in one generation
    MaxConcurrent   \* scheduling.maxConcurrent

S == {Steps[i] : i \in 1..Len(Steps)}
Idx(s) == CHOOSE i \in 1..Len(Steps) : Steps[i] = s
Edges == S \X S
MaxGroup == CHOOSE k \in 1..Len(Steps) : \A s \in S : Cardinality(Group[s]) <= k /\ \E t \in S : Cardinality(Group[t]) = k

VARIABLES
    node,   \* node[n]: the record below
    deps,   \* deps[n]: the nodes n waits for, as the plan last said
    run,    \* run[n]: events the controller has written about n since a person or the world last acted on it
    room    \* the waiting nodes for which there has been a moment, while they waited, with their
            \* dependencies done and a place free

vars == <<node, deps, run, room>>

(***************************************************************************)
(* phase    "new"            not started, or sent back to the beginning    *)
(*          "at"             at `step`, working or about to                *)
(*          "parked"         at the human gate `step`, waiting             *)
(*          "must-escalate"  a guard or a route has decided; the           *)
(*                           `escalated` event has not been written yet    *)
(*          "guarded"        `guard-exceeded` has been written; only       *)
(*                           `escalated` can follow                        *)
(*          "done", "escalated"                                            *)
(*          "unknown"        in flight when the pipeline was changed: its  *)
(*                           place in the new pipeline is not known, and   *)
(*                           it is not followed until it is sent back to   *)
(*                           the beginning                                 *)
(* out      the steps of the current group with a task running             *)
(* exits    <<step, exit>> for the group members that have exited          *)
(* rounds   loop-backs taken per edge, this generation                     *)
(* hops     steps entered, this generation                                 *)
(* work     tasks dispatched, this generation                              *)
(* stopped  the step the node stood at when it last escalated              *)
(* recheck  the gate a node returns to when its checks pass again          *)
(* via      how the node came to `step`                                    *)
(* waiting  put back at a step and not yet let through                     *)
(***************************************************************************)
Fresh ==
    [phase |-> "new", step |-> "-", out |-> {}, exits |-> {}, rounds |-> [e \in Edges |-> 0],
     hops |-> 0, work |-> 0, gen |-> 0, stopped |-> "-", recheck |-> "-", via |-> "-", waiting |-> FALSE]

Init ==
    /\ node = [n \in Nodes |-> Fresh]
    /\ deps = [n \in Nodes |-> {}]
    /\ run = [n \in Nodes |-> 0]
    /\ room = {}   \* filled by the first event: the plan

Live(r) == r.phase \in {"at", "parked"}
Active(r) == r.phase = "at" /\ ~r.waiting
OthersActive(n) == Cardinality({m \in Nodes \ {n} : Active(node[m])})
\* A dependency that is not being followed may be done: it is given the benefit of the doubt.
DepsDone(n) == \A d \in deps[n] : node[d].phase \in {"done", "unknown"}

\* Controller.enterStep
Enter(r, t, how) ==
    IF r.hops + 1 > MaxHops
        THEN [r EXCEPT !.hops = @ + 1, !.phase = "must-escalate", !.stopped = r.step, !.out = {}, !.exits = {}]
        ELSE [r EXCEPT !.hops = @ + 1, !.phase = "at", !.step = t, !.via = how, !.out = {}, !.exits = {}]

\* Controller.route
Route(r, from, t, how) ==
    IF t = "node-done"
        THEN [r EXCEPT !.phase = "done", !.step = "-", !.out = {}, !.exits = {}, !.recheck = "-"]
    ELSE IF t = "escalate"
        THEN [r EXCEPT !.phase = "must-escalate", !.stopped = from, !.out = {}, !.exits = {}]
    ELSE IF Idx(t) <= Idx(from)
        THEN LET r2 == [r EXCEPT !.rounds[<<from, t>>] = @ + 1]
             IN  IF r2.rounds[<<from, t>>] > MaxRounds
                    THEN [r2 EXCEPT !.phase = "must-escalate", !.stopped = from, !.out = {}, !.exits = {}]
                    ELSE Enter(r2, t, how)
    ELSE Enter(r, t, how)

\* Controller.newGeneration
Again(r) ==
    [r EXCEPT !.phase = "new", !.step = "-", !.out = {}, !.exits = {}, !.rounds = [e \in Edges |-> 0],
              !.hops = 0, !.work = 0, !.gen = @ + 1, !.recheck = "-", !.via = "-", !.waiting = FALSE, !.stopped = "-"]

\* A node that has not started starts at the entry step, when its dependencies are
\* done and there is a place for it.  A node put back at a step waits for a place.
\*
\* The controller writes nothing when a node starts: the first event about it
\* comes a tick later, and by then the places may be taken again.  So the model
\* cannot ask that there is a place now.  It asks that there was one at some
\* moment while the node waited (`room`), which is less than the code ensures
\* and as much as a ledger can show.
Waits(r) == r.phase = "new" \/ (r.phase = "at" /\ r.waiting)
CanBegin(n) ==
    LET r == node[n]
    IN  \/ r.phase = "at" /\ ~r.waiting
        \/ Waits(r) /\ n \in room
Begun(r) ==
    IF r.phase = "new" THEN Enter(r, Entry, "start") ELSE [r EXCEPT !.waiting = FALSE]

GroupExit(xs) ==
    IF \E p \in xs : p[2] = "failed" THEN "failed"
    ELSE IF \E p \in xs : p[2] = "blocked" THEN "blocked"
    ELSE "done"

-----------------------------------------------------------------------------
(* The events.  `e` is [k, n, s, x, g]: kind, node, step, and a detail.    *)

\* A task was started for step e.s.
Dispatched(e) ==
    LET r == Begun(node[e.n])
    IN  /\ CanBegin(e.n)
        /\ r.phase = "at"
        /\ e.s \in Group[r.step]
        /\ Kind[e.s] \in {"agent", "judge"}
        /\ e.s \notin r.out
        /\ \A p \in r.exits : p[1] # e.s
        /\ node' = [node EXCEPT ![e.n] = [r EXCEPT !.out = @ \cup {e.s}, !.work = @ + 1]]
        /\ UNCHANGED deps

\* That task ended with exit e.x.  The last of a group routes the node.
Exited(e) ==
    LET r == node[e.n]
        xs == r.exits \cup {<<e.s, e.x>>}
        all == {p[1] : p \in xs} = Group[r.step]
    IN  /\ r.phase = "at"
        /\ e.s \in r.out
        /\ node' = [node EXCEPT ![e.n] =
              IF Kind[e.s] = "judge" THEN [r EXCEPT !.out = @ \ {e.s}]    \* `judged` routes it
              ELSE IF ~all THEN [r EXCEPT !.out = @ \ {e.s}, !.exits = xs]
              ELSE Route(r, r.step, On[r.step][IF Cardinality(Group[r.step]) = 1 THEN e.x ELSE GroupExit(xs)], "route")]
        /\ UNCHANGED deps

\* A judge's verdict was read.  Whatever it says, the node takes on.done.
Judged(e) ==
    LET r == node[e.n]
    IN  /\ r.phase = "at" /\ r.step = e.s /\ Kind[e.s] = "judge" /\ r.out = {}
        /\ node' = [node EXCEPT ![e.n] = Route(r, e.s, On[e.s].done, "route")]
        /\ UNCHANGED deps

\* A check step's commands finished: e.x is "done" or "failed".
\* A node whose base was brought in while it was parked runs its checks again;
\* each that passes leads to the next, and the last leads back to the gate.
Checked(e) ==
    LET r == Begun(node[e.n])
    IN  /\ CanBegin(e.n)
        /\ r.phase = "at" /\ r.step = e.s /\ Kind[e.s] = "check"
        /\ \/ /\ r.recheck = "-" \/ e.x = "failed"
              /\ node' = [node EXCEPT ![e.n] = Route([r EXCEPT !.recheck = "-"], e.s, On[e.s][e.x], "route")]
           \/ /\ r.recheck # "-" /\ e.x = "done"
              /\ \E t \in S :
                    /\ \/ t \in BaseMoves[r.recheck].recheck /\ t # e.s
                       \/ t = r.recheck
                    /\ node' = [node EXCEPT ![e.n] = Enter([r EXCEPT !.recheck = IF t = r.recheck THEN "-" ELSE @], t, "route")]
        /\ UNCHANGED deps

\* The node stopped at a human gate.  A node the provider reports as waiting
\* for its merge is parked at a gate without having been through the pipeline.
Parked(e) ==
    LET r == Begun(node[e.n])
    IN  /\ Kind[e.s] = "human"
        /\ \/ CanBegin(e.n) /\ r.phase = "at" /\ r.step = e.s
           \/ node[e.n].phase = "new" /\ node[e.n].gen = 0
        /\ node' = [node EXCEPT ![e.n] =
              IF CanBegin(e.n) /\ r.phase = "at" /\ r.step = e.s
                 THEN [r EXCEPT !.phase = "parked"]
                 ELSE [node[e.n] EXCEPT !.phase = "parked", !.step = e.s, !.via = "adopted"]]
        /\ UNCHANGED deps

\* The fact the gate waits for was observed, or a person signed off.
Cleared(e) ==
    LET r == node[e.n]
    IN  /\ r.phase = "parked" /\ r.step = e.s
        /\ node' = [node EXCEPT ![e.n] = Route(r, e.s, On[e.s].done, "gate")]
        /\ UNCHANGED deps

\* The work was refused at the gate: by a person, or, at a gate whose spec
\* allows it, by the controller on a fact the forge reported (checks that
\* failed, a review that asks for changes).  Either way the gate's `failed`
\* route is taken, so the rounds along it are bounded as any loop-back is.
\* Like a cleared gate, it is the world acting and not the controller keeping
\* itself busy: each refusal needs a fact that has not refused the node before.
Rejected(e) ==
    LET r == node[e.n]
    IN  /\ r.phase = "parked" /\ r.step = e.s
        /\ e.x = "human" \/ (e.x = "controller" /\ e.s \in Refusable)
        /\ node' = [node EXCEPT ![e.n] = Route(r, e.s, On[e.s].failed, "route")]
        /\ UNCHANGED deps

\* A guard fired.  It is always followed by `escalated`.
GuardExceeded(e) ==
    LET r == node[e.n]
    IN  /\ \/ Live(r) \/ r.phase = "must-escalate"
           \/ r.phase = "new" /\ r.hops = 0
        /\ node' = [node EXCEPT ![e.n] = [r EXCEPT !.phase = "guarded", !.out = {}, !.exits = {},
                                                  !.stopped = IF r.phase = "must-escalate" THEN @ ELSE r.step]]
        /\ UNCHANGED deps

\* The node stopped for a person.
Escalated(e) ==
    LET r == node[e.n]
    IN  /\ r.phase \in {"new", "at", "parked", "must-escalate", "guarded"}
        /\ node' = [node EXCEPT ![e.n] =
              [r EXCEPT !.phase = "escalated", !.step = "-", !.out = {}, !.exits = {}, !.waiting = FALSE,
                        !.stopped = IF r.phase \in {"must-escalate", "guarded"} THEN @ ELSE r.step]]
        /\ UNCHANGED deps

\* The provider reports the node as already merged: done without running.
Adopted(e) ==
    /\ node[e.n].phase = "new"
    /\ node' = [node EXCEPT ![e.n] = [@ EXCEPT !.phase = "done"]]
    /\ UNCHANGED deps

\* Sent back to the beginning: by a person, by a ruling, or because what the
\* node was handed has changed.  Anything running is dropped.
Reopened(e) ==
    LET r == node[e.n]
    IN  /\ r.phase # "new" \/ r.gen > 0
        /\ node' = [node EXCEPT ![e.n] = Again(r)]
        /\ UNCHANGED deps

\* The pipeline was changed while this node was part-way through the old one.
Lost(e) ==
    /\ node' = [node EXCEPT ![e.n] = [Fresh EXCEPT !.phase = "unknown"]]
    /\ UNCHANGED deps

\* Whatever is written about a node that is not being followed is let by.
Unfollowed(e) ==
    /\ e.k \notin {"graph", "lost", "reopened"}
    /\ node[e.n].phase = "unknown"

\* Put back at step e.s.  A person may do it to an escalated node (`retry`):
\* at the step it stopped at, or at another that is not beyond a gate and is
\* not irreversible.  The controller does it to a parked node whose base moved.
PutBack(e) ==
    LET r == node[e.n]
        between == {Steps[i] : i \in (Idx(r.stopped) + 1)..Idx(e.s)}
    IN  /\ e.s \in S
        /\ \/ /\ e.x = "human"
              /\ r.phase = "escalated" /\ r.stopped \in S
              /\ \/ e.s = r.stopped
                 \/ e.s \notin Irreversible /\ \A b \in between : Kind[b] # "human"
              /\ node' = [node EXCEPT ![e.n] =
                    [Again(r) EXCEPT !.phase = "at", !.step = e.s, !.waiting = TRUE,
                                     !.via = IF e.s = r.stopped THEN r.via ELSE "retry"]]
           \/ /\ e.x = "controller"
              /\ r.phase = "parked"
              /\ e.s \in BaseMoves[r.step].recheck \cup BaseMoves[r.step].conflicts
              /\ node' = [node EXCEPT ![e.n] =
                    [Again(r) EXCEPT !.phase = "at", !.step = e.s, !.waiting = TRUE, !.via = "base",
                                     !.recheck = IF e.s \in BaseMoves[r.step].recheck THEN r.step ELSE "-"]]
        /\ UNCHANGED deps

\* The plan was derived again: e.g is what each node now waits for.
Planned(e) ==
    /\ deps' = e.g
    /\ UNCHANGED node

Core(e) ==
    CASE Unfollowed(e) -> UNCHANGED <<node, deps>>
      [] ~Unfollowed(e) /\ e.k = "lost" -> Lost(e)
      [] ~Unfollowed(e) /\ e.k = "dispatched" -> Dispatched(e)
      [] ~Unfollowed(e) /\ e.k = "exited" -> Exited(e)
      [] ~Unfollowed(e) /\ e.k = "judged" -> Judged(e)
      [] ~Unfollowed(e) /\ e.k = "check" -> Checked(e)
      [] ~Unfollowed(e) /\ e.k = "gate-parked" -> Parked(e)
      [] ~Unfollowed(e) /\ e.k = "gate-cleared" -> Cleared(e)
      [] ~Unfollowed(e) /\ e.k = "gate-rejected" -> Rejected(e)
      [] ~Unfollowed(e) /\ e.k = "guard-exceeded" -> GuardExceeded(e)
      [] ~Unfollowed(e) /\ e.k = "escalated" -> Escalated(e)
      [] ~Unfollowed(e) /\ e.k = "adopted" -> Adopted(e)
      [] ~Unfollowed(e) /\ e.k = "reopened" -> Reopened(e)
      [] ~Unfollowed(e) /\ e.k = "put-back" -> PutBack(e)
      [] ~Unfollowed(e) /\ e.k = "graph" -> Planned(e)

\* Events only the controller causes, as against a person or the world outside.
Machine == {"dispatched", "exited", "judged", "check", "gate-parked", "guard-exceeded", "escalated"}

Step(e) ==
    /\ Core(e)
    /\ run' = IF e.k = "graph" THEN run
              ELSE [run EXCEPT ![e.n] = IF e.k \in Machine THEN @ + 1 ELSE 0]
    /\ room' = {n \in Nodes :
            /\ Waits(node'[n])
            /\ \/ n \in room /\ Waits(node[n]) /\ node[n].gen = node'[n].gen
               \/ /\ node'[n].phase = "new" => \A d \in deps'[n] : node'[d].phase \in {"done", "unknown"}
                  /\ Cardinality({m \in Nodes \ {n} : Active(node'[m])}) < MaxConcurrent}

\* The most events the controller can write about one node before it must wait
\* for a person or for the world: each step entered costs at most a dispatch and
\* an exit per group member, or one check, or one parking; then a guard and a stop.
RunLimit == (MaxHops + 1) * (2 * MaxGroup + 1) + 2

-----------------------------------------------------------------------------
(* What is claimed of every state.                                         *)

\* guards.maxRounds: no edge is taken more often, and the pass that would
\* exceed it escalates instead of entering the step.
BoundedRounds ==
    \A n \in Nodes, ed \in Edges :
        /\ node[n].rounds[ed] <= MaxRounds + 1
        /\ node[n].rounds[ed] > MaxRounds => node[n].phase \in {"must-escalate", "guarded", "escalated"}

\* guards.maxHops, likewise.
BoundedHops ==
    \A n \in Nodes :
        /\ node[n].hops <= MaxHops + 1
        /\ node[n].hops > MaxHops => node[n].phase \in {"must-escalate", "guarded", "escalated"}

\* So the work one generation can cost is bounded before it starts: no more
\* tasks than steps entered, times the widest group.
BoundedWork == \A n \in Nodes : node[n].work <= MaxHops * MaxGroup

\* scheduling.maxConcurrent, as the spec reference words it: live, unparked nodes at once.
ConcurrencyBound == Cardinality({n \in Nodes : Active(node[n])}) <= MaxConcurrent

\* The controller cannot keep itself busy: left alone, every node comes to rest
\* (done, escalated, or parked at a gate) within RunLimit events.
ComesToRest == \A n \in Nodes : run[n] <= RunLimit

\* An irreversible step is reached from a cleared gate, or by a retry of that same step.
IrreversibleBehindGate ==
    \A n \in Nodes : (node[n].phase = "at" /\ node[n].step \in Irreversible) => node[n].via = "gate"

TypeOK ==
    \A n \in Nodes :
        /\ node[n].phase \in {"new", "at", "parked", "must-escalate", "guarded", "done", "escalated", "unknown"}
        /\ node[n].step \in S \cup {"-"}
        /\ node[n].out \subseteq S
        /\ (node[n].phase \in {"at", "parked"}) => node[n].step \in S
        /\ (node[n].phase # "at") => node[n].out = {}
=============================================================================
