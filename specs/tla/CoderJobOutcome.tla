---------------------------- MODULE CoderJobOutcome ----------------------------
EXTENDS Naturals
CONSTANT Bug
(* Two jobs share one execution slot. A second job is represented by its grant
   counter; result and follow-up below belong only to the first job. *)
VARIABLES phase, result, frozen, follow, reviewed, auth, head, grants, archived, second
vars == <<phase, result, frozen, follow, reviewed, auth, head, grants, archived, second>>

Init == /\ phase = "queued" /\ result = "none" /\ frozen = "none"
        /\ follow = "none" /\ reviewed = FALSE /\ auth = 0 /\ head = 1
        /\ grants = 0 /\ archived = FALSE /\ second = 0

Start == /\ phase = "queued" /\ ~archived
         /\ phase' = "running" /\ auth' = head /\ grants' = grants + 1
         /\ UNCHANGED <<result, frozen, follow, reviewed, head, archived, second>>

Publish(outcome) == /\ result' = outcome /\ frozen' = outcome /\ auth' = 0
                    /\ phase' = IF outcome = "interrupted" THEN "review" ELSE "closed"
                    /\ UNCHANGED <<follow, reviewed, head, grants, archived, second>>

Finish(g) == /\ phase = "running" /\ auth = g /\ g = head
             /\ Publish("completed")
Failed == /\ phase = "running" /\ auth = head /\ Publish("failed")
Cancel == /\ phase \in {"queued", "running"} /\ Publish("canceled")
Interrupt == /\ phase \in {"running", "paused"}
             /\ IF Bug = "split-stop"
                 THEN /\ phase' = "review" /\ auth' = 0
                      /\ UNCHANGED <<result, frozen, follow, reviewed, head, grants, archived, second>>
                 ELSE Publish("interrupted")
LateFinish == /\ Bug = "late-overwrite" /\ phase = "review"
              /\ result' = "completed"
              /\ UNCHANGED <<phase, frozen, follow, reviewed, auth, head, grants, archived, second>>

(* A verified, sealed checkpoint is not a result. Only the successor gets a
   grant; interrupted or abandoned handoffs use Interrupt. *)
Pause == /\ phase = "running" /\ head = 1 /\ ~archived
         /\ phase' = "paused" /\ auth' = 0
         /\ UNCHANGED <<result, frozen, follow, reviewed, head, grants, archived, second>>
Resume == /\ phase = "paused" /\ ~archived
          /\ phase' = "running" /\ head' = 2 /\ auth' = 2 /\ grants' = grants + 1
          /\ UNCHANGED <<result, frozen, follow, reviewed, archived, second>>
Archive == /\ ~archived /\ archived' = TRUE
           /\ UNCHANGED <<phase, result, frozen, follow, reviewed, auth, head, grants, second>>
ReconcileArchived == /\ archived /\ phase \in {"running", "paused"} /\ Interrupt

Accept == /\ result # "none" /\ follow = "none" /\ follow' = "pending"
          /\ UNCHANGED <<phase, result, frozen, reviewed, auth, head, grants, archived, second>>
Deliver == /\ follow = "pending" /\ follow' \in {"delivered", "review"}
           /\ UNCHANGED <<phase, result, frozen, reviewed, auth, head, grants, archived, second>>
Review == /\ phase = "review" /\ phase' = "closed" /\ reviewed' = TRUE
          /\ result' = IF Bug = "review-overwrites" THEN "completed" ELSE result
          /\ follow' = IF Bug = "review-replays" THEN "none" ELSE follow
          /\ UNCHANGED <<frozen, auth, head, grants, archived, second>>
ClaimSecond == /\ ~archived /\ second = 0
               /\ (phase = "closed" \/ (Bug = "released-slot" /\ result # "none"))
               /\ second' = 1
               /\ UNCHANGED <<phase, result, frozen, follow, reviewed, auth, head, grants, archived>>

Next == Start \/ (\E g \in 1..2 : Finish(g)) \/ Failed \/ Cancel \/ Interrupt \/ LateFinish
        \/ Pause \/ Resume \/ Archive \/ ReconcileArchived \/ Accept \/ Deliver \/ Review \/ ClaimSecond
Progress == phase = "closed" /\ follow \in {"delivered", "review"}
Tick == Progress /\ UNCHANGED vars
Spec == Init /\ [][Next \/ Tick]_vars /\ WF_vars(Accept) /\ WF_vars(Deliver)
        /\ (IF Bug = "skip-archived-reconcile" THEN TRUE ELSE WF_vars(ReconcileArchived))
        /\ WF_vars(Start \/ Cancel)

ReviewHasResult == phase = "review" => result = "interrupted"
ImmutableResult == result = frozen
NoSlotReuse == second = 1 => phase = "closed"
Revoked == phase # "running" => auth = 0
SafeContinuation == grants = 2 => head = 2
DeliveryUsesResult == follow # "none" => result # "none"
ReviewKeepsDelivery == [][Review => follow' = follow]_vars
PublishedSettles == (result # "none") ~> (follow \in {"delivered", "review"})
ArchiveSettles == (archived /\ phase \in {"running", "paused"}) ~> (result # "none")
===============================================================================
