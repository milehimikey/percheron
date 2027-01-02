----------------------------- MODULE NodeTrace -----------------------------
(***************************************************************************)
(* Node.tla, allowed only the events of one recorded ledger, in order.     *)
(* `percheron trace --out <dir>` writes the module that extends this one   *)
(* with the engagement's pipeline and its events.  TLC then either reads   *)
(* the whole ledger, checking the properties of Node.tla at every event,   *)
(* or stops (as a deadlock) at the first event the model does not allow.   *)
(***************************************************************************)
EXTENDS Node

CONSTANT Trace      \* the ledger's events, as Node.tla names them

VARIABLE i          \* the next event to read

TInit == Init /\ i = 1
TNext ==
    \/ /\ i <= Len(Trace)
       /\ Step(Trace[i])
       /\ i' = i + 1
    \/ /\ i > Len(Trace)
       /\ UNCHANGED <<node, deps, run, room, i>>
TSpec == TInit /\ [][TNext]_<<node, deps, run, room, i>>
=============================================================================
