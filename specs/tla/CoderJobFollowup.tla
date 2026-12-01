---------------------------- MODULE CoderJobFollowup ----------------------------
EXTENDS Naturals
CONSTANT Bug
(* One result owed to one recipient thread.
   `state` is the ledger's follow-up record. `runtime` is the session runtime's
   own record of the current grant: "none" (nothing reached the session input)
   or "delivered". `deliveries` counts the notices that actually reached the
   input. The recipient being mid-turn does not appear anywhere: its input
   queue merges a notice at the next step boundary, so the handoff never waits
   for an idle recipient and the model's reaction is never a ledger fact. *)
VARIABLES state, generation, observed, grant, attempts, deliveries, runtime, held, unsafe
vars == <<state, generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>

MaxAttempts == 3

Init == /\ state = "published" /\ generation = 1 /\ observed = 0 /\ grant = 0
        /\ attempts = 0 /\ deliveries = 0 /\ runtime = "none" /\ held = FALSE /\ unsafe = FALSE

Accept == /\ state = "published"
          /\ state' = (IF Bug = "receipt-without-work" THEN "orphaned" ELSE "pending")
          /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>
ObserveHead == /\ observed' = generation
                /\ UNCHANGED <<state, generation, grant, attempts, deliveries, runtime, held, unsafe>>
(* The host binds the current head before it takes a one-shot grant. *)
Claim == /\ state = "pending"
         /\ attempts < MaxAttempts
         /\ observed # 0
         /\ ((observed = generation /\ ~held) \/ Bug = "stale-idle")
         /\ state' = "granted" /\ grant' = grant + 1 /\ runtime' = "none"
         /\ unsafe' = (observed # generation \/ held)
         /\ UNCHANGED <<generation, observed, attempts, deliveries, held>>
(* The runtime hands the notice to the session's own input channel. A request
   lost in transit leaves no record behind. *)
Start == /\ state = "granted"
         /\ state' = "running" /\ attempts' = attempts + 1
         /\ runtime' \in {"none", "delivered"}
         /\ deliveries' = deliveries + (IF runtime' = "delivered" THEN 1 ELSE 0)
         /\ UNCHANGED <<generation, observed, grant, held, unsafe>>
(* The runtime explicitly reported that nothing reached the input: that is
   positive evidence of non-delivery, so the grant is returned. *)
ReplyNotDelivered == /\ state = "running" /\ runtime = "none"
                     /\ state' = "pending"
                     /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>
ReplyOk == /\ state = "running"
           /\ (runtime = "delivered" \/ Bug = "receipt-without-delivery")
           /\ state' = "processed"
           /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>
(* A lost reply is never evidence of anything. The grant stays running until
   the host reads the runtime's own record: a delivered notice is settled, an
   unknown grant is granted again. *)
Probe == /\ state = "running"
        /\ state' = (IF runtime = "delivered" THEN "processed" ELSE "pending")
        /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>
(* Treating a busy recipient as a failed hand-off returns a grant whose notice
   already reached the input, and the job is delivered twice. *)
BusyIsLoss == /\ Bug = "busy-is-loss" /\ state = "running" /\ runtime = "delivered"
             /\ state' = "pending"
             /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>
LoseRuntime == /\ generation < 3
               /\ generation' = generation + 1
               /\ state' = (IF state \in {"granted", "running"}
                              THEN IF Bug = "replay" THEN "pending" ELSE "review"
                              ELSE state)
               /\ runtime' = "none"
               /\ UNCHANGED <<observed, grant, attempts, deliveries, held, unsafe>>
(* A replaced runtime process in the same session cannot say what its
   predecessor handed over either. Only the runtime instance that holds the
   grant may return it, so a lost instance leaves the job for review. *)
RetireRuntime == /\ state \in {"granted", "running"}
                 /\ state' = (IF Bug = "replay" THEN "pending" ELSE "review")
                 /\ runtime' = "none"
                 /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, held, unsafe>>
LateReceipt == /\ Bug = "stale-receipt" /\ state = "review" /\ grant # 0
              /\ state' = "processed" /\ unsafe' = TRUE
              /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held>>
Review == /\ state = "review"
          /\ state' = (IF Bug = "review-requeues" THEN "pending" ELSE "reviewed")
          /\ UNCHANGED <<generation, observed, grant, attempts, deliveries, runtime, held, unsafe>>
ToggleHold == /\ held' = ~held
              /\ UNCHANGED <<state, generation, observed, grant, attempts, deliveries, runtime, unsafe>>
Next == Accept \/ ObserveHead \/ Claim \/ Start \/ ReplyNotDelivered \/ ReplyOk \/ Probe \/ BusyIsLoss
        \/ LoseRuntime \/ RetireRuntime \/ LateReceipt \/ Review \/ ToggleHold
Spec == Init /\ [][Next]_vars

AcceptanceKeepsWork == state # "orphaned"
CurrentAuthorization == ~unsafe
NoReplay == deliveries <= 1
(* A result is recorded as processed only once its notice has reached the
   session input: the ledger never claims the session was told when it was not. *)
SettledMeansDelivered == state = "processed" => deliveries >= 1
================================================================================
