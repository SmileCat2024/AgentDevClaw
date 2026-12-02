------------------------ MODULE CoderJobOutcomeDelivery ------------------------
EXTENDS Naturals
CONSTANT Bug
(* One published outcome. The input retains the notice identity even after
   consumption. A destination change without evidence requires review. *)
VARIABLES delivery, input, attempts, seen, durable, epoch
vars == <<delivery, input, attempts, seen, durable, epoch>>
Init == /\ delivery \in {"pending", "processed", "review"}
        /\ input = "empty" /\ attempts = 0 /\ seen = 0 /\ epoch = 1
        /\ durable = (delivery = "processed")
Grant == /\ delivery = "pending" /\ attempts < 3
         /\ delivery' = "granted" /\ attempts' = attempts + 1
         /\ UNCHANGED <<input, seen, durable, epoch>>
Enqueue == /\ delivery = "granted"
           /\ (~durable \/ Bug = "unstable-id")
           /\ input' = "queued" /\ durable' = TRUE /\ delivery' = "sent"
           /\ UNCHANGED <<attempts, seen, epoch>>
Reject == /\ delivery = "granted" /\ delivery' = "pending"
          /\ UNCHANGED <<input, attempts, seen, durable, epoch>>
LostReply == /\ delivery = "sent"
             /\ delivery' = IF Bug = "unstable-id" /\ attempts < 3 THEN "pending" ELSE "review"
             /\ UNCHANGED <<input, attempts, seen, durable, epoch>>
Settle == /\ delivery \in {"sent", "granted"} /\ durable
          /\ delivery' = "processed" /\ UNCHANGED <<input, attempts, seen, durable, epoch>>
Consume == /\ input = "queued" /\ input' = "consumed" /\ seen' = seen + 1
           /\ UNCHANGED <<delivery, attempts, durable, epoch>>
Stop == /\ input = "queued" /\ Bug = "stop-drops"
        /\ input' = "empty" /\ UNCHANGED <<delivery, attempts, seen, durable, epoch>>
Change == /\ epoch = 1 /\ epoch' = 2
          /\ delivery' = IF delivery \in {"granted", "sent"} THEN "review" ELSE delivery
          /\ UNCHANGED <<input, attempts, seen, durable>>
(* The finite retry budget bounds exploration; pending at the bound is
   still owed, not a protocol deadlock. *)
Idle == /\ (delivery \in {"processed", "review"} \/ (delivery = "pending" /\ attempts = 3))
        /\ UNCHANGED vars
Next == Grant \/ Enqueue \/ Reject \/ LostReply \/ Settle \/ Consume \/ Stop \/ Change \/ Idle
Spec == Init /\ [][Next]_vars
NoDuplicate == seen <= 1
StopKeepsQueued == durable /\ attempts > 0 => input # "empty"
ProcessedHasEvidence == delivery = "processed" => durable
================================================================================
