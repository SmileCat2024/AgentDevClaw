---------------------- MODULE CoderJobExecutionHandoff ----------------------
EXTENDS Naturals
CONSTANT Bug
VARIABLES phase, head, grants, result, unsafe, online, checkpoint, failed
vars == <<phase, head, grants, result, unsafe, online, checkpoint, failed>>
Init == /\ phase = "running" /\ head = "old" /\ grants = 0
        /\ result = "none" /\ unsafe = FALSE /\ online = TRUE /\ checkpoint = FALSE /\ failed = FALSE

\* SQLite and WorkThread do not share a transaction. The host persists the
\* seal first and may crash at any subsequent boundary. Host restart changes
\* no durable fact and may re-drive either operation with the same handoff ID.
\* A retry after a failed head change seals again, but the interrupted grant
\* is already under review, so that seal is never verified.
Seal(verified) == /\ online /\ phase \in {"running", "abandoned"} /\ result = "none"
         /\ phase' = (IF (verified /\ phase = "running") \/ Bug = "grant-without-checkpoint" THEN "sealed" ELSE "sealed-review")
         /\ checkpoint' = (verified /\ phase = "running")
         /\ UNCHANGED <<head, grants, result, unsafe, online, failed>>
\* The head change did not land. The fence was raised for a change that never
\* happened, so it is released at the failure point; the grant it revoked stays
\* revoked, and the original head is the authority again.
FailHeadChange == /\ head = "old" /\ phase \in {"sealed", "sealed-review"} /\ ~failed
                 /\ failed' = TRUE
                 /\ phase' = (IF Bug = "stale-fence" THEN phase ELSE "abandoned")
                 /\ UNCHANGED <<head, grants, result, unsafe, online, checkpoint>>
CommitHead(successor) ==
  /\ online /\ head = "old"
  /\ (phase \in {"sealed", "sealed-review"} \/ (Bug = "unsealed-head" /\ phase = "running"))
  /\ head' = successor
  /\ UNCHANGED <<phase, grants, result, unsafe, online, checkpoint, failed>>
Activate == /\ online /\ grants < 2
            /\ (phase = "sealed" \/ (Bug = "repeat-grant" /\ phase = "active"))
            /\ (head = "new" \/ Bug = "early-grant" \/ (Bug = "wrong-head" /\ head = "other"))
            /\ phase' = "active" /\ grants' = grants + 1
            /\ UNCHANGED <<head, result, unsafe, online, checkpoint, failed>>
ActivateWithoutGrant == /\ online /\ phase = "sealed-review" /\ head = "new"
                        /\ phase' = "activated-review"
                        /\ UNCHANGED <<head, grants, result, unsafe, online, checkpoint, failed>>
SubmitOld == /\ result = "none"
             /\ (phase = "running"
                 \/ (Bug = "submit-through-seal" /\ phase = "sealed")
                 \/ (Bug = "abandon-revives-grant" /\ phase = "abandoned"))
             /\ result' = "old" /\ unsafe' = (phase # "running" \/ head # "old")
             /\ UNCHANGED <<phase, head, grants, online, checkpoint, failed>>
SubmitNew == /\ phase = "active" /\ result = "none"
               /\ result' = "new"
               /\ UNCHANGED <<phase, head, grants, unsafe, online, checkpoint, failed>>
Review == /\ online /\ phase \in {"running", "sealed", "active", "abandoned"} /\ result = "none"
          /\ phase' = "review"
          /\ UNCHANGED <<head, grants, result, unsafe, online, checkpoint, failed>>
Restart == online' = ~online /\ UNCHANGED <<phase, head, grants, result, unsafe, checkpoint, failed>>
Next == Seal(TRUE) \/ Seal(FALSE) \/ FailHeadChange \/ CommitHead("new") \/ CommitHead("other")
        \/ Activate \/ ActivateWithoutGrant
        \/ SubmitOld \/ SubmitNew \/ Review \/ Restart
Spec == Init /\ [][Next]_vars
HeadRequiresSeal == head = "new" => phase # "running"
NewGrantRequiresHead == grants > 0 => head = "new"
NewGrantRequiresCheckpoint == grants > 0 => checkpoint
AtMostOneNewGrant == grants <= 1
RetiredCannotPublish == ~unsafe
\* Once a head change has failed, its interrupted grant is dead. A retry may
\* still advance the head, but nothing resumes on the new head.
FailedHeadChangeNeverGrants == failed => grants = 0
================================================================================
