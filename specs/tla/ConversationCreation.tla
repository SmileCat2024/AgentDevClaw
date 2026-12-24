--------------------- MODULE ConversationCreation ---------------------
EXTENDS Naturals
CONSTANTS Mode, Entry, Outcome
\* One local creation, an unrelated previous project and one older list read.
\* No subsequent stop/archive. A branch receipt can precede registration;
\* a loaded runtime can appear in the list before either HTTP receipt.
VARIABLES server, receipt, board, away, op, child, old, switch, seen
vars == <<server, receipt, board, away, op, child, old, switch, seen>>
Init == /\ server = "idle" /\ receipt = FALSE /\ board = FALSE /\ away = FALSE
        /\ op = "waiting" /\ child = FALSE /\ old = "none" /\ switch = "none" /\ seen = FALSE
Start == /\ server \in {"idle", "admitted", "registered"}
         /\ server' = CASE server = "idle" -> "admitted"
                        [] server = "admitted" -> "registered"
                        [] OTHER -> Outcome
         /\ UNCHANGED <<receipt, board, away, op, child, old, switch, seen>>
Ack == /\ server # "idle" /\ ~receipt /\ (Entry # "create" \/ server = "ready")
       /\ receipt' = TRUE
       /\ op' = IF Mode = "settle-away" /\ away THEN "done" ELSE op
       /\ UNCHANGED <<server, board, away, child, old, switch, seen>>
Leave == /\ ~away /\ away' = TRUE
         /\ UNCHANGED <<server, receipt, board, op, child, old, switch, seen>>
Threads == /\ ~board /\ board' = TRUE
           /\ UNCHANGED <<server, receipt, away, op, child, old, switch, seen>>
\* Viewer registration alone does not prove successful session restoration.
List == /\ server \in {"registered", "ready"} /\ ~child
        /\ child' = (server = "ready" \/ Mode = "viewer-only") /\ seen' = child'
        /\ UNCHANGED <<server, receipt, away, op, old, switch, board>>
OldRead == /\ old = "none" /\ ~child /\ server # "ready" /\ old' = "pending"
           /\ UNCHANGED <<server, receipt, away, op, child, switch, board, seen>>
OldReply == /\ old = "pending" /\ old' = "returned"
            /\ child' = IF Mode = "no-fence" THEN FALSE ELSE child
            /\ UNCHANGED <<server, receipt, away, op, switch, board, seen>>
Probe == /\ receipt /\ op = "waiting"
         /\ (server \in {"ready", "failed"} \/ (Mode = "missing" /\ server = "admitted"))
         /\ op' = IF server = "ready" THEN "done" ELSE "error"
         /\ child' = (child \/ server = "ready")
         /\ seen' = (seen \/ child')
         /\ switch' = IF server # "ready" \/ (away /\ Mode # "force") THEN "none"
                       ELSE IF away THEN "stolen" ELSE "entered"
         /\ UNCHANGED <<server, receipt, away, board, old>>
Next == Start \/ Ack \/ Leave \/ Threads \/ List \/ OldRead \/ OldReply \/ Probe \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(Ack) /\ WF_vars(Probe)
Covered == child /\ (receipt \/ Mode # "no-correlation")
Pending == server # "idle" /\ op # "done" /\ ~Covered
Relay == Mode = "two-owners" /\ receipt /\ board /\ ~child /\ op # "done"
Rows == (IF child THEN 1 ELSE 0) + (IF Pending THEN 1 ELSE 0) + (IF Relay THEN 1 ELSE 0)
Unique == Rows <= 1
Continuous == server # "idle" => Rows >= 1
CorrectGroup == ~(Mode = "inherit" /\ Entry = "create" /\ Pending)
NoFalseFailure == op = "error" => server = "failed"
NoSteal == switch # "stolen"
ReadyOnly == child => server = "ready"
NoRegression == seen => child
Converges == <>(IF Outcome = "ready" THEN child /\ op = "done" /\ (away \/ switch = "entered")
                ELSE op = "error" /\ switch = "none")
======================================================================
