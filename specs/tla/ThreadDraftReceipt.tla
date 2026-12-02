------------------------- MODULE ThreadDraftReceipt -------------------------
EXTENDS Naturals, Sequences
\* One thread; Reopen replaces its visit but not its conversation draft.
\* Recovery may correspond to automatic return or an explicit user action.
CONSTANT Mode
VARIABLES visit, head, draft, submitted, fault
vars == <<visit, head, draft, submitted, fault>>
Empty == [text |-> <<>>, attachments |-> {}]
Idle == [phase |-> "idle", visit |-> 0, head |-> 0, content |-> Empty]
Init == /\ visit = 1 /\ head = 1 /\ submitted = Idle /\ fault = "none"
        /\ draft = [text |-> <<"old">>, attachments |-> {1}]
Capture == /\ submitted = Idle /\ draft # Empty
           /\ submitted' = [phase |-> "prepare", visit |-> visit, head |-> head, content |-> draft]
           /\ draft' = IF Mode = "defer-clear" THEN draft ELSE Empty
           /\ fault' = IF draft' # Empty THEN "capture-retains-draft" ELSE fault
           /\ UNCHANGED <<visit, head>>
Advance == /\ head = 1 /\ head' = 2 /\ UNCHANGED <<visit, draft, submitted, fault>>
Reopen == /\ visit = 1 /\ visit' = 2 /\ UNCHANGED <<head, draft, submitted, fault>>
Type == /\ Len(draft.text) < 2
        /\ draft' = [draft EXCEPT !.text = Append(@, "next")]
        /\ UNCHANGED <<visit, head, submitted, fault>>
Attach == /\ 2 \notin draft.attachments /\ draft' = [draft EXCEPT !.attachments = @ \cup {2}]
          /\ UNCHANGED <<visit, head, submitted, fault>>
Discard == /\ draft # Empty /\ draft' = Empty /\ UNCHANGED <<visit, head, submitted, fault>>
Prepare == /\ submitted.phase = "prepare"
           /\ LET sameVisit == visit = submitted.visit
                  canPost == sameVisit /\ (head = submitted.head \/ Mode # "fence-on-head")
              IN /\ submitted' = [submitted EXCEPT !.phase = IF canPost THEN "posted" ELSE "recoverable"]
                 /\ fault' = IF sameVisit /\ ~canPost THEN "head-fences-send" ELSE fault
           /\ UNCHANGED <<visit, head, draft>>
Ack == /\ submitted.phase = "posted" /\ submitted' = Idle
       /\ draft' = IF Mode = "clear-on-ack" THEN Empty ELSE draft
       /\ fault' = IF draft' # draft THEN "ack-edits-draft" ELSE fault
       /\ UNCHANGED <<visit, head>>
Reject == /\ submitted.phase = "posted"
          /\ submitted' = [submitted EXCEPT !.phase = "recoverable"]
          /\ UNCHANGED <<visit, head, draft, fault>>
Recover == /\ submitted.phase = "recoverable" /\ (draft = Empty \/ Mode = "overwrite-on-reject")
           /\ draft' = submitted.content /\ submitted' = Idle
           /\ fault' = IF draft # Empty THEN "recovery-overwrites" ELSE fault
           /\ UNCHANGED <<visit, head>>
Next == Capture \/ Advance \/ Reopen \/ Type \/ Attach \/ Discard \/ Prepare \/ Ack \/ Reject \/ Recover
        \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
CaptureEmptiesDraft == fault # "capture-retains-draft"
HeadDoesNotCancelSend == fault # "head-fences-send"
ReceiptPreservesDraft == fault # "ack-edits-draft"
RecoveryRequiresEmptyDraft == fault # "recovery-overwrites"
=============================================================================
