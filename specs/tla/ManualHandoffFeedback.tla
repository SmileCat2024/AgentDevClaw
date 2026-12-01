--------------------- MODULE ManualHandoffFeedback ---------------------
EXTENDS Naturals
CONSTANT Mode
VARIABLES visit, op, phase, accepted, seen, reply, revision, fault
vars == <<visit, op, phase, accepted, seen, reply, revision, fault>>
Init == /\ visit = 1 /\ op = 0 /\ phase = "idle" /\ accepted = 0
        /\ seen = 0 /\ reply = {} /\ revision = 0 /\ fault = "none"
Click == /\ op = 0 /\ visit \notin reply /\ op' = visit /\ reply' = reply \cup {visit}
         /\ phase' = IF Mode = "silent-click" THEN "idle" ELSE "submitting"
         /\ UNCHANGED <<visit, accepted, seen, revision, fault>>
Duplicate == /\ op # 0 /\ visit \in reply /\ Mode = "duplicate-post"
             /\ fault' = "duplicate" /\ UNCHANGED <<visit, op, phase, accepted, seen, reply, revision>>
Admit(id) == /\ accepted = 0 /\ id \in 1..3
             /\ accepted' = id /\ revision' = 1
             /\ UNCHANGED <<visit, op, phase, seen, reply, fault>>
ObserveAdmission == /\ accepted # 0 /\ seen = 0
                    /\ seen' = accepted
                    /\ UNCHANGED <<visit, op, phase, accepted, reply, revision, fault>>
Reopen == /\ visit = 1 /\ visit' = 2 /\ op' = 0 /\ phase' = "idle"
          /\ UNCHANGED <<accepted, seen, reply, revision, fault>>
Resolve(id, p) == /\ id \in reply /\ reply' = reply \ {id}
                  /\ LET current == id = visit /\ op # 0 IN
                     /\ phase' = IF current \/ (Mode = "old-response" /\ op # 0) THEN p ELSE phase
                     /\ fault' = IF ~current /\ Mode = "old-response" /\ op # 0 THEN "old-response" ELSE fault
                  /\ UNCHANGED <<visit, op, accepted, seen, revision>>
AfterCommitRead == /\ phase = "loading" /\ revision # 2 /\ revision' = 2
                   /\ UNCHANGED <<visit, op, phase, accepted, seen, reply, fault>>

\* The operation can finish before the original POST returns, or a delayed
\* admission event can be delivered after a newer authoritative thread read.
ReadSettled == /\ accepted # 0 /\ revision = 1 /\ revision' = 2
               /\ UNCHANGED <<visit, op, phase, accepted, seen, reply, fault>>
Indicator == CASE phase = "loading" /\ revision = 2 -> "body"
               [] phase = "loading" /\ Mode = "gap-after-response" -> "idle"
               [] phase \in {"submitting", "unconfirmed"} /\ seen # 0
                  /\ (revision = 1 \/ Mode = "stale-admission")
                  /\ (seen = op \/ Mode = "any-admission") -> "accepted"
               [] OTHER -> phase
Next == Click \/ Duplicate \/ (\E id \in 1..3: Admit(id)) \/ ObserveAdmission \/ Reopen
        \/ (\E id \in reply, p \in {"loading", "unconfirmed", "rejected"}: Resolve(id, p))
        \/ AfterCommitRead \/ ReadSettled \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
ClickHasFeedback == (op = visit /\ visit \in reply) => Indicator # "idle"
OnlyMatchingAdmission == (Indicator = "accepted") => (seen = op /\ accepted = op)
SettledNotAccepted == (revision = 2) => Indicator # "accepted"
CurrentVisitOnly == fault # "old-response"
NoDuplicatePost == fault # "duplicate"
NoResponseGap == (phase = "loading" /\ revision # 2) => Indicator = "loading"
=============================================================================
