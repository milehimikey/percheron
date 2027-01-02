---------------------------- MODULE NodeExplore ----------------------------
(***************************************************************************)
(* Every event the model allows, for one small pipeline and two nodes, the *)
(* second waiting on the first:                                            *)
(*                                                                         *)
(*   implement -> validate -> review || critique -> merge -> publish       *)
(*   (agent)      (check)     (agents, together)    (gate)   (check that   *)
(*                                                            cannot be    *)
(*                                                            taken back)  *)
(*                                                                         *)
(* A failure at validate, review or critique goes back to implement.       *)
(* A refusal of the merge, by a person or by what the forge reported,      *)
(* sends it back to implement too.  When                                   *)
(* the base moves under a node parked at merge, validate runs again, and a *)
(* conflict goes to implement.                                             *)
(***************************************************************************)
EXTENDS Node

CONSTANT MaxGen     \* how many times a node may be sent back, to keep the search finite

X_Steps == <<"implement", "validate", "review", "critique", "merge", "publish">>
X_Kind == [s \in S |->
    CASE s \in {"implement", "review", "critique"} -> "agent"
      [] s \in {"validate", "publish"} -> "check"
      [] s = "merge" -> "human"]
X_To(d, h, b, f) == [done |-> d, handoff |-> h, blocked |-> b, failed |-> f]
X_On == [s \in S |->
    CASE s = "implement" -> X_To("validate", "validate", "escalate", "escalate")
      [] s = "validate" -> X_To("review", "escalate", "escalate", "implement")
      [] s \in {"review", "critique"} -> X_To("merge", "merge", "escalate", "implement")
      [] s = "merge" -> X_To("publish", "escalate", "escalate", "implement")
      [] s = "publish" -> X_To("node-done", "escalate", "escalate", "escalate")]
X_Group == [s \in S |-> IF s \in {"review", "critique"} THEN {"review", "critique"} ELSE {s}]
X_BaseMoves == [s \in S |-> IF s = "merge" THEN [recheck |-> {"validate"}, conflicts |-> {"implement"}]
                                        ELSE [recheck |-> {}, conflicts |-> {}]]
X_Deps == [n \in Nodes |-> IF n = "second" THEN {"first"} ELSE {}]

Exits == {"done", "handoff", "blocked", "failed"}
Events ==
    [k : {"dispatched", "judged", "gate-parked", "gate-cleared", "guard-exceeded", "escalated", "reopened"},
     n : Nodes, s : S, x : {"-"}, g : {<<>>}]
    \cup [k : {"gate-rejected"}, n : Nodes, s : S, x : {"human", "controller"}, g : {<<>>}]
    \cup [k : {"exited"}, n : Nodes, s : S, x : Exits, g : {<<>>}]
    \cup [k : {"check"}, n : Nodes, s : S, x : {"done", "failed"}, g : {<<>>}]
    \cup [k : {"put-back"}, n : Nodes, s : S, x : {"human", "controller"}, g : {<<>>}]

XNext == \E e \in Events : Step(e)
XSpec ==
    /\ node = [n \in Nodes |-> Fresh] /\ deps = X_Deps /\ run = [n \in Nodes |-> 0]
    /\ room = {n \in Nodes : X_Deps[n] = {}}
    /\ [][XNext]_vars

Bounded == \A n \in Nodes : node[n].gen <= MaxGen
\* For `check.sh node-limits`, which takes a rule out of the model: a count that
\* rule kept small may then grow without end, and the search has to stop anyway.
Finite == \A n \in Nodes : node[n].work <= 2 * RunLimit /\ run[n] <= 2 * RunLimit
=============================================================================
