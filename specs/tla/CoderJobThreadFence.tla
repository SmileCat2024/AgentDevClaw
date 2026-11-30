----------------------- MODULE CoderJobThreadFence -----------------------
EXTENDS Naturals
CONSTANT Bug
VARIABLES head, closed, nextGrant, oldJob, pending, operation, revision, authorized, wroteUnread
vars == <<head, closed, nextGrant, oldJob, pending, operation, revision, authorized, wroteUnread>>
fence == <<revision, authorized, wroteUnread>>
Init == /\ head = 1 /\ closed = FALSE /\ nextGrant = 0
        /\ oldJob = "executing" /\ pending = TRUE /\ operation = "idle"
        /\ revision = 1 /\ authorized = 0 /\ wroteUnread = FALSE

FinishOld == /\ oldJob = "executing" /\ ~closed
             /\ oldJob' = "terminal"
             /\ UNCHANGED <<head, closed, nextGrant, pending, operation, fence>>
\* Even when the previous job has already finished, a head transition must
\* fence the empty execution slot before the WorkThread mutation.
Seal == /\ operation = "idle"
        /\ nextGrant = 0
        /\ operation' = "sealed"
        /\ closed' = (Bug # "seal-only-job" \/ oldJob = "executing")
        /\ UNCHANGED <<head, pending, nextGrant, oldJob, fence>>
MarkUncertain == /\ operation = "sealed" /\ oldJob = "executing"
                 /\ oldJob' = "review"
                 /\ UNCHANGED <<head, closed, nextGrant, pending, operation, fence>>
FinishNext == /\ nextGrant # 0 /\ ~closed
              /\ nextGrant' = 0
              /\ UNCHANGED <<head, closed, oldJob, pending, operation, fence>>
Authorize == /\ operation = "sealed"
             /\ authorized' = revision
             /\ UNCHANGED <<head, closed, nextGrant, oldJob, pending, operation, revision, wroteUnread>>
ConcurrentWrite == /\ operation = "sealed" /\ revision = 1
                   /\ revision' = 2
                   /\ UNCHANGED <<head, closed, nextGrant, oldJob, pending, operation, authorized, wroteUnread>>
Commit == /\ operation = "sealed"
          /\ head' = 2 /\ operation' = "committed"
          /\ authorized # 0
          /\ (authorized = revision \/ Bug = "skip-revision-cas")
          /\ wroteUnread' = (authorized # revision)
          /\ UNCHANGED <<closed, nextGrant, oldJob, pending, revision, authorized>>
Activate == /\ operation = "committed" /\ oldJob # "executing"
            /\ operation' = "active" /\ closed' = FALSE
            /\ UNCHANGED <<head, nextGrant, oldJob, pending, fence>>
ClaimNext == /\ pending /\ ~closed /\ oldJob = "terminal"
             /\ nextGrant' = head /\ pending' = FALSE
             /\ UNCHANGED <<head, closed, oldJob, operation, fence>>
\* Review can block indefinitely until an operator resolves it. Read-only
\* inspection is still possible, including when all modeled work is done.
ResolveReview == /\ oldJob = "review" /\ ~closed
                 /\ oldJob' = "terminal"
                 /\ UNCHANGED <<head, closed, nextGrant, pending, operation, fence>>
Inspect == UNCHANGED vars
Next == FinishOld \/ FinishNext \/ Seal \/ MarkUncertain \/ Authorize \/ ConcurrentWrite
     \/ Commit \/ Activate \/ ClaimNext \/ ResolveReview \/ Inspect
Spec == Init /\ [][Next]_vars
NoClaimDuringFence == operation \in {"sealed", "committed"} => closed
NoOldGrantAcrossCommit == head = 2 => nextGrant # 1
CommitUsesAuthorizedRevision == ~wroteUnread
=============================================================================
