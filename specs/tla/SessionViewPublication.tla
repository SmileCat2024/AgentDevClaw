-------------------------- MODULE SessionViewPublication --------------------------
EXTENDS Naturals

CONSTANT Mode
VARIABLES view, token, failure
vars == <<view, token, failure>>
Sessions == {"a", "b"}
Bodies == {"unknown", "empty", "present"}
GenerationLimit == 3

Snapshot(session, generation, body, leaseOwner) ==
  [session |-> session, generation |-> generation, body |-> body, leaseOwner |-> leaseOwner]

Init ==
  /\ view = Snapshot("a", 0, "present", "a")
  /\ token = [session |-> "a", generation |-> 0, active |-> FALSE]
  /\ failure = "none"

Capture ==
  /\ ~token.active
  /\ token' = [session |-> view.session, generation |-> view.generation, active |-> TRUE]
  /\ UNCHANGED <<view, failure>>

Deliver ==
  /\ token.active
  /\ token' = [token EXCEPT !.active = FALSE]
  /\ LET same == token.session = view.session
         current == same /\ token.generation = view.generation
     IN IF same /\ (current \/ Mode = "identity-only")
        THEN /\ view' = [view EXCEPT !.leaseOwner = token.session]
             /\ failure' = IF current THEN failure ELSE "old-generation"
        ELSE UNCHANGED <<view, failure>>

Publish(session, body, cachedLease) ==
  /\ session # view.session /\ view.generation < GenerationLimit
  /\ LET generation == view.generation + 1
         expected == IF cachedLease THEN session ELSE "none"
         next == Snapshot(session, generation,
                     IF Mode = "wipe-provided-body" THEN "unknown" ELSE body,
                     IF Mode = "carry-old-lease" THEN view.leaseOwner ELSE expected)
         \* The composer notification calls readers synchronously. It is not a
         \* browser paint, and the observer can capture an asynchronous token.
         during == IF Mode = "notify-early" THEN
                     [next EXCEPT !.generation = view.generation, !.leaseOwner = view.leaseOwner]
                   ELSE next
     IN /\ view' = next
        /\ failure' = CASE during.generation # next.generation -> "early-observer"
                         [] during.body # body -> "dropped-baseline"
                         [] during.leaseOwner # expected -> "foreign-lease"
                         [] OTHER -> failure
  /\ UNCHANGED token

Next == Capture \/ Deliver
        \/ \E session \in Sessions, body \in Bodies, cachedLease \in BOOLEAN:
             Publish(session, body, cachedLease)
Spec == Init /\ [][Next]_vars

ObserverSeesCommittedGeneration == failure # "early-observer"
ProvidedBaselineSurvives == failure # "dropped-baseline"
ObserverSeesOnlyIncomingLease == failure # "foreign-lease"
ReturnedVisitCannotApply == failure # "old-generation"
=============================================================================
