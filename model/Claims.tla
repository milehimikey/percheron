------------------------------- MODULE Claims -------------------------------
(***************************************************************************)
(* How controllers that share an engagement keep off each other's nodes.   *)
(*                                                                         *)
(* One node is modelled: claims on different nodes do not interact.  The   *)
(* code this describes is Controller.claim, Controller.releaseClaims and   *)
(* the writes a tick makes once it holds a claim                           *)
(* (src/controller/controller.ts).                                         *)
(*                                                                         *)
(* A controller that wants to act on the node reads its own clock, and     *)
(*   - if it holds a claim with more than half its life left, acts;        *)
(*   - otherwise reads the ledger; a live claim by someone else means it   *)
(*     leaves the node alone; else it appends a claim, on condition that   *)
(*     nothing was written about the node since that read.                 *)
(* Having claimed, it writes the node's state with no further condition.   *)
(*                                                                         *)
(* Three things the protocol cannot control are parameters here:           *)
(*   Stall  how long a controller may take between reading its clock and   *)
(*          finishing the write that reading allowed;                      *)
(*   Skew   how far apart two controllers' clocks may be;                  *)
(*   Fenced whether the node's state is written on condition that the      *)
(*          writer's claim is still the last one (it is not, today).       *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
    Controllers,    \* who may run the engagement
    TTL,            \* how long a claim lasts; even
    Stall,          \* see above
    Skew,           \* see above
    Fenced,         \* see above
    CondRelease,    \* whether a release is appended on condition that the releaser's claim is still the last
    MaxTime         \* the model stops the clock here

ASSUME TTL \in Nat /\ TTL % 2 = 0 /\ Stall \in Nat /\ Skew \in Nat /\ Fenced \in BOOLEAN /\ CondRelease \in BOOLEAN

None == [by |-> "none", until |-> 0]

VARIABLES
    now,        \* real time; no controller can read it
    skew,       \* skew[c]: how far c's clock runs ahead of real time
    last,       \* the last claim on the ledger
    dirty,      \* dirty[c]: the ledger was written about the node since c last read it
    held,       \* held[c]: when c believes its claim lapses, by its own clock; 0 = holds none
    pc,         \* pc[c]: "idle", "read", "acting", "releasing"
    snap,       \* snap[c]: the last claim as c last read it
    t0,         \* t0[c]: c's clock when it began what it is doing
    began,      \* began[c]: real time when it began (for Stall only)
    stale       \* a controller wrote the node's state when its claim was no longer the last

vars == <<now, skew, last, dirty, held, pc, snap, t0, began, stale>>

clock(c) == now + skew[c]

\* Controllers are interchangeable: TLC need not tell runs apart that differ only in who is who.
Interchangeable == Permutations(Controllers)

\* Every controller's read is now out of date.
Written == [c \in Controllers |-> TRUE]

Init ==
    /\ now = 0
    /\ skew \in [Controllers -> 0..Skew]
    /\ last = None
    /\ dirty = [c \in Controllers |-> FALSE]
    /\ held = [c \in Controllers |-> 0]
    /\ pc = [c \in Controllers |-> "idle"]
    /\ snap = [c \in Controllers |-> None]
    /\ t0 = [c \in Controllers |-> 0]
    /\ began = [c \in Controllers |-> 0]
    /\ stale = FALSE

\* c holds a claim with more than half its life left: it acts without reading the ledger.
ActOnHeldClaim(c) ==
    /\ pc[c] = "idle"
    /\ 2 * (held[c] - clock(c)) > TTL
    /\ pc' = [pc EXCEPT ![c] = "acting"]
    /\ began' = [began EXCEPT ![c] = now]
    /\ UNCHANGED <<now, skew, last, dirty, held, snap, t0, stale>>

\* Otherwise it notes the time and reads the ledger.
Read(c) ==
    /\ pc[c] = "idle"
    /\ 2 * (held[c] - clock(c)) <= TTL
    /\ pc' = [pc EXCEPT ![c] = "read"]
    /\ snap' = [snap EXCEPT ![c] = last]
    /\ dirty' = [dirty EXCEPT ![c] = FALSE]
    /\ t0' = [t0 EXCEPT ![c] = clock(c)]
    /\ began' = [began EXCEPT ![c] = now]
    /\ UNCHANGED <<now, skew, last, held, stale>>

\* What it read shows a live claim by another controller: leave the node alone.
Yield(c) ==
    /\ pc[c] = "read"
    /\ snap[c].by \notin {"none", c}
    /\ snap[c].until > t0[c]
    /\ pc' = [pc EXCEPT ![c] = "idle"]
    /\ held' = [held EXCEPT ![c] = 0]
    /\ UNCHANGED <<now, skew, last, dirty, snap, t0, began, stale>>

\* No live claim by another: append one, if nothing was written since the read.
Claim(c) ==
    /\ pc[c] = "read"
    /\ ~(snap[c].by \notin {"none", c} /\ snap[c].until > t0[c])
    /\ IF ~dirty[c]
          THEN /\ last' = [by |-> c, until |-> t0[c] + TTL]
               /\ dirty' = Written
               /\ held' = [held EXCEPT ![c] = t0[c] + TTL]
               /\ pc' = [pc EXCEPT ![c] = "acting"]
          ELSE /\ held' = [held EXCEPT ![c] = 0]       \* another controller wrote first
               /\ pc' = [pc EXCEPT ![c] = "idle"]
               /\ UNCHANGED <<last, dirty>>
    /\ UNCHANGED <<now, skew, snap, t0, began, stale>>

\* The write the claim was for: the node's state, and the events of one step.
Write(c) ==
    /\ pc[c] = "acting"
    /\ pc' = [pc EXCEPT ![c] = "idle"]
    /\ IF Fenced /\ last.by # c
          THEN /\ held' = [held EXCEPT ![c] = 0]       \* refused: the claim was lost
               /\ UNCHANGED <<dirty, stale>>
          ELSE /\ dirty' = Written
               /\ stale' = (stale \/ last.by # c)
               /\ UNCHANGED held
    /\ UNCHANGED <<now, skew, last, snap, t0, began>>

\* A controller that stops on purpose gives the node back: a claim that ends now.
\* With CondRelease it first reads the ledger, and the append is refused if
\* anything was written about the node since.
BeginRelease(c) ==
    /\ pc[c] = "idle"
    /\ held[c] > clock(c)
    /\ pc' = [pc EXCEPT ![c] = "releasing"]
    /\ t0' = [t0 EXCEPT ![c] = clock(c)]
    /\ began' = [began EXCEPT ![c] = now]
    /\ snap' = [snap EXCEPT ![c] = last]
    /\ dirty' = [dirty EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<now, skew, last, held, stale>>

Release(c) ==
    /\ pc[c] = "releasing"
    /\ pc' = [pc EXCEPT ![c] = "idle"]
    /\ held' = [held EXCEPT ![c] = 0]
    /\ IF CondRelease /\ (snap[c].by # c \/ dirty[c])
          THEN UNCHANGED <<last, dirty>>
          ELSE /\ last' = [by |-> c, until |-> t0[c]]
               /\ dirty' = Written
    /\ UNCHANGED <<now, skew, snap, t0, began, stale>>

\* A controller dies, wherever it is, and comes back remembering nothing.
Crash(c) ==
    /\ pc' = [pc EXCEPT ![c] = "idle"]
    /\ held' = [held EXCEPT ![c] = 0]
    /\ UNCHANGED <<now, skew, last, dirty, snap, t0, began, stale>>

\* Time passes, but never so far that a controller in the middle of something
\* has taken longer than Stall over it.  This is the assumption, not the protocol.
Tick ==
    /\ now < MaxTime
    /\ \A c \in Controllers : pc[c] # "idle" => now + 1 - began[c] <= Stall
    /\ now' = now + 1
    /\ UNCHANGED <<skew, last, dirty, held, pc, snap, t0, began, stale>>

Next ==
    \/ Tick
    \/ \E c \in Controllers :
        \/ ActOnHeldClaim(c) \/ Read(c) \/ Yield(c) \/ Claim(c) \/ Write(c)
        \/ BeginRelease(c) \/ Release(c) \/ Crash(c)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ now \in 0..MaxTime
    /\ pc \in [Controllers -> {"idle", "read", "acting", "releasing"}]
    /\ last.by \in Controllers \cup {"none"}

\* Two controllers are never both about to write the node.
OneWriter == Cardinality({c \in Controllers : pc[c] = "acting"}) <= 1

\* No controller writes the node after another has claimed it.
NoStaleWrite == ~stale

\* A controller that believes it holds the node is the one the ledger names.
\* (What a release by a controller that has lost the node can break.)
HolderIsNamed == \A c \in Controllers : pc[c] = "acting" => last.by = c
=============================================================================
