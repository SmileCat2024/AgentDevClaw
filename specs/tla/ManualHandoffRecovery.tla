---------------------- MODULE ManualHandoffRecovery ----------------------
EXTENDS Naturals
CONSTANT Mode
VARIABLES journal, worker, barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck
vars == <<journal, worker, barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Init == /\ journal = "absent" /\ worker = "none" /\ barrier = FALSE /\ edge = "none"
        /\ ready = FALSE /\ runs = 0 /\ seen = "idle" /\ method = "none" /\ misses = 0
        /\ acceptedSeen = FALSE /\ repostAfterAck = FALSE
Click == /\ seen = "idle" /\ seen' = "submitting" /\ method' = "POST"
         /\ UNCHANGED <<journal, worker, barrier, edge, ready, runs, misses, acceptedSeen, repostAfterAck>>
Reserve == /\ method = "POST" /\ worker = "none"
           /\ (journal = "absent" \/ (Mode = "replay-runs-again" /\ journal = "interrupted" /\ runs < 2))
           /\ journal' = "reserved" /\ worker' = "reserved" /\ runs' = runs + 1
           /\ UNCHANGED <<barrier, edge, ready, seen, method, misses, acceptedSeen, repostAfterAck>>
PlantBarrier == /\ worker = "reserved" /\ edge = "none" /\ ~barrier
                /\ barrier' = TRUE /\ worker' = "planted"
                /\ UNCHANGED <<journal, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
PersistAdmission == /\ worker = "planted" /\ journal' = "accepted" /\ worker' = "transform"
                    /\ UNCHANGED <<barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
AdmissionWriteFails == /\ worker = "planted" /\ journal' = "failed" /\ worker' = "none"
                       /\ barrier' = (Mode = "leak-admission-barrier")
                       /\ UNCHANGED <<edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
InvalidResult == /\ worker = "transform" /\ journal' = "failed" /\ worker' = "none"
                 /\ barrier' = (Mode = "leak-invalid-result-barrier")
                 /\ UNCHANGED <<edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Prepare == /\ worker = "transform" /\ journal' = "prepared" /\ worker' = "prepared"
           /\ UNCHANGED <<barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Ready == /\ worker = "prepared" /\ ready' = TRUE
         /\ UNCHANGED <<journal, worker, barrier, edge, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Commit == /\ worker = "prepared" /\ (ready \/ Mode = "ignore-ready")
          /\ edge' = "mine" /\ barrier' = FALSE /\ worker' = "committed"
          /\ UNCHANGED <<journal, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Settle == /\ worker = "committed" /\ journal' = "committed" /\ worker' = "none"
          /\ UNCHANGED <<barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Crash == /\ worker # "none" /\ worker' = "none"
         /\ UNCHANGED <<journal, barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Sweep == /\ worker = "none" /\ barrier /\ barrier' = FALSE
         /\ UNCHANGED <<journal, worker, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
OtherCommit == /\ worker = "none" /\ ~barrier /\ edge = "none" /\ edge' = "other"
               /\ UNCHANGED <<journal, worker, barrier, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Recover == /\ method = "GET" /\ worker = "none" /\ journal \in {"reserved", "accepted", "prepared"}
           /\ journal' = IF (journal = "prepared" /\ edge = "mine")
                              \/ (Mode = "any-head-proves-commit" /\ edge # "none")
                         THEN "committed" ELSE "interrupted"
           /\ UNCHANGED <<worker, barrier, edge, ready, runs, seen, method, misses, acceptedSeen, repostAfterAck>>
Ack == /\ method # "none"
       /\ (journal \in {"accepted", "prepared"} /\ worker # "none")
          \/ (Mode = "reservation-confirms" /\ journal = "reserved")
       /\ seen' = "accepted" /\ method' = "GET" /\ acceptedSeen' = TRUE /\ misses' = 0
       /\ UNCHANGED <<journal, worker, barrier, edge, ready, runs, repostAfterAck>>
TerminalReply == /\ method # "none" /\ journal \in {"committed", "failed", "interrupted"}
                 /\ seen' = journal /\ method' = "none"
                 /\ UNCHANGED <<journal, worker, barrier, edge, ready, runs, misses, acceptedSeen, repostAfterAck>>
LostOrTimedOut == /\ method # "none" /\ misses < 4
                  /\ misses' = misses + 1
                  /\ seen' = IF misses' = 4 THEN "paused" ELSE "unconfirmed"
                  /\ method' = IF misses' = 4 THEN "none" ELSE "GET"
                  /\ UNCHANGED <<journal, worker, barrier, edge, ready, runs, acceptedSeen, repostAfterAck>>
Resume == /\ seen = "paused" /\ seen' = IF acceptedSeen THEN "accepted" ELSE "submitting"
          /\ method' = "GET" /\ misses' = 0
          /\ UNCHANGED <<journal, worker, barrier, edge, ready, runs, acceptedSeen, repostAfterAck>>
MissingReply == /\ method = "GET" /\ misses < 3
                /\ (journal = "absent" \/ journal = "interrupted" \/ acceptedSeen)
                /\ (~acceptedSeen \/ Mode = "repost-after-admission")
                /\ method' = "POST" /\ misses' = misses + 1
                /\ repostAfterAck' = (repostAfterAck \/ acceptedSeen)
                /\ UNCHANGED <<journal, worker, barrier, edge, ready, runs, seen, acceptedSeen>>
Next == Click \/ Reserve \/ PlantBarrier \/ PersistAdmission \/ AdmissionWriteFails \/ InvalidResult
        \/ Prepare \/ Ready \/ Commit \/ Settle \/ Crash \/ Sweep \/ OtherCommit \/ Recover
        \/ Ack \/ TerminalReply \/ LostOrTimedOut \/ Resume \/ MissingReply \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
AtMostOneExecution == runs <= 1
SuccessHasExactEdge == journal = "committed" => edge = "mine"
HeadRequiresReady == edge = "mine" => ready
AcceptanceHasBarrier == acceptedSeen => journal # "reserved" /\ journal # "absent"
FailureReleasesBarrier == journal = "failed" => ~barrier
NoRepeatPostAfterAcceptance == ~repostAfterAck
=============================================================================
