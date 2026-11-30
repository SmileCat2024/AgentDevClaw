---------------------- MODULE CoderJobExecutionHandoff ----------------------
EXTENDS Naturals
CONSTANT Bug
VARIABLES phase, head, grants, result, unsafe, online, checkpoint
vars == <<phase, head, grants, result, unsafe, online, checkpoint>>
Init == /\ phase = "running" /\ head = "old" /\ grants = 0
        /\ result = "none" /\ unsafe = FALSE /\ online = TRUE /\ checkpoint = FALSE

\* SQLite and WorkThread do not share a transaction. The host persists the
\* seal first and may crash at any subsequent boundary. Host restart changes
\* no durable fact and may re-drive either operation with the same handoff ID.
Seal(verified) == /\ online /\ phase = "running" /\ result = "none"
        /\ phase' = (IF verified \/ Bug = "grant-without-checkpoint" THEN "sealed" ELSE "sealed-review")
        /\ checkpoint' = verified
        /\ UNCHANGED <<head, grants, result, unsafe, online>>
CommitHead(successor) ==
  /\ online /\ head = "old"
  /\ (phase \in {"sealed", "sealed-review"} \/ (Bug = "unsealed-head" /\ phase = "running"))
  /\ head' = successor
  /\ UNCHANGED <<phase, grants, result, unsafe, online, checkpoint>>
Activate == /\ online /\ grants < 2
            /\ phase = "sealed" \/ (Bug = "repeat-grant" /\ phase = "active")
            /\ head = "new" \/ Bug = "early-grant" \/ (Bug = "wrong-head" /\ head = "other")
            /\ phase' = "active" /\ grants' = grants + 1
            /\ UNCHANGED <<head, result, unsafe, online, checkpoint>>
ActivateWithoutGrant == /\ online /\ phase = "sealed-review" /\ head = "new"
                        /\ phase' = "activated-review"
                        /\ UNCHANGED <<head, grants, result, unsafe, online, checkpoint>>
SubmitOld == /\ result = "none"
             /\ phase = "running" \/ (Bug = "submit-through-seal" /\ phase = "sealed")
             /\ result' = "old" /\ unsafe' = (phase # "running" \/ head # "old")
             /\ UNCHANGED <<phase, head, grants, online, checkpoint>>
SubmitNew == /\ phase = "active" /\ result = "none"
              /\ result' = "new"
              /\ UNCHANGED <<phase, head, grants, unsafe, online, checkpoint>>
Review == /\ online /\ phase \in {"running", "sealed", "active"} /\ result = "none"
          /\ phase' = "review"
          /\ UNCHANGED <<head, grants, result, unsafe, online, checkpoint>>
Restart == online' = ~online /\ UNCHANGED <<phase, head, grants, result, unsafe, checkpoint>>
Next == Seal(TRUE) \/ Seal(FALSE) \/ CommitHead("new") \/ CommitHead("other") \/ Activate \/ ActivateWithoutGrant
     \/ SubmitOld \/ SubmitNew \/ Review \/ Restart
Spec == Init /\ [][Next]_vars
HeadRequiresSeal == head = "new" => phase # "running"
NewGrantRequiresHead == grants > 0 => head = "new"
NewGrantRequiresCheckpoint == grants > 0 => checkpoint
AtMostOneNewGrant == grants <= 1
RetiredCannotPublish == ~unsafe
=============================================================================
