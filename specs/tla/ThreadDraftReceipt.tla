------------------------- MODULE ThreadDraftReceipt -------------------------
EXTENDS Naturals
CONSTANT Mode
VARIABLES visit, head, edit, text, images, send, fault
vars == <<visit, head, edit, text, images, send, fault>>
NoSend == [phase |-> "idle", visit |-> 0, head |-> 0, edit |-> 0, images |-> {}]
Init == /\ visit = 1 /\ head = 1 /\ edit = 1 /\ text = "same"
        /\ images = {1} /\ send = NoSend /\ fault = "none"
Capture == /\ send = NoSend /\ text # "empty"
           /\ send' = [phase |-> "prepare", visit |-> visit, head |-> head, edit |-> edit, images |-> images]
           /\ UNCHANGED <<visit, head, edit, text, images, fault>>
Advance == /\ head = 1 /\ head' = 2 /\ UNCHANGED <<visit, edit, text, images, send, fault>>
Reopen == /\ visit = 1 /\ visit' = 2 /\ UNCHANGED <<head, edit, text, images, send, fault>>
Edit(t) == /\ edit < 3 /\ edit' = edit + 1 /\ text' = t
           /\ UNCHANGED <<visit, head, images, send, fault>>
Attach == /\ 2 \notin images /\ images' = images \cup {2}
          /\ UNCHANGED <<visit, head, edit, text, send, fault>>
Post == /\ send.phase = "prepare"
        /\ LET live == visit = send.visit
               allowed == live /\ (head = send.head \/ Mode # "head-fences-send")
           IN /\ send' = IF allowed THEN [send EXCEPT !.phase = "posted"] ELSE NoSend
              /\ fault' = IF live /\ ~allowed THEN "head-fences-send" ELSE fault
        /\ UNCHANGED <<visit, head, edit, text, images>>
Ack == /\ send.phase = "posted"
       /\ LET current == visit = send.visit
              sameEdit == edit = send.edit
              clear == (current \/ Mode = "same-key-only") /\ (sameEdit \/ Mode = "ignore-edit")
          IN /\ text' = IF clear THEN "empty" ELSE text
             /\ images' = IF Mode = "clear-image-bucket" THEN {} ELSE images \ send.images
             /\ fault' = CASE clear /\ ~current -> "old-visit"
                          [] clear /\ ~sameEdit -> "new-edit"
                          [] ~((images \ send.images) \subseteq images') -> "new-image"
                          [] OTHER -> fault
       /\ send' = NoSend /\ UNCHANGED <<visit, head, edit>>
Reject == /\ send.phase = "posted" /\ send' = NoSend
          /\ UNCHANGED <<visit, head, edit, text, images, fault>>
Next == Capture \/ Advance \/ Reopen \/ (\E t \in {"same", "changed"}: Edit(t)) \/ Attach \/ Post \/ Ack \/ Reject
        \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
HeadDoesNotCancelSend == fault # "head-fences-send"
OnlyCurrentVisitClears == fault # "old-visit"
OnlyCapturedEditClears == fault # "new-edit"
NewAttachmentsRemain == fault # "new-image"
=============================================================================
