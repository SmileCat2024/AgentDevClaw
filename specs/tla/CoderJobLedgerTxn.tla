-------------------------- MODULE CoderJobLedgerTxn --------------------------
EXTENDS Naturals
CONSTANT Bug
VARIABLES disk, staged, owner, op, observed, phase, published, accepted, created, grants, registered, settled
vars == <<disk, staged, owner, op, observed, phase, published, accepted, created, grants, registered, settled>>
Workers == {1, 2}
\* `followup` is the delivery record of one published result: "none" (not
\* accepted yet), "pending" (a notification is owed), "live" (a one-shot grant
\* is outstanding), "done" (the notice reached the session and was settled).
Idle == [status |-> "absent", followup |-> "none", report |-> FALSE]
Init == /\ disk = Idle /\ staged = Idle /\ observed = Idle
        /\ owner = 0 /\ op = "none" /\ phase = "idle"
        /\ published = FALSE /\ accepted = FALSE /\ created = FALSE /\ grants = 0 /\ registered = FALSE
        /\ settled = FALSE

Eligible(s, command) == CASE command = "submit" -> s.status = "absent"
                         [] command = "claim" -> s.status = "queued"
                         [] command = "register" -> s.status = "running" /\ ~s.report
                         [] command = "finish" -> s.status = "running" /\ (s.report \/ Bug = "publish-unregistered")
                         [] command = "retire" -> s.status = "running"
                         [] command = "accept" -> s.status = "terminal" /\ s.followup = "none"
                         [] command = "grant" -> (s.followup = "pending" \/ Bug = "followup-unchecked")
                         [] command = "requeue" -> (s.followup = "live" \/ Bug = "followup-unchecked")
                         [] command = "settle" -> (s.followup = "live" \/ Bug = "followup-unchecked")
Apply(s, command) == CASE command = "submit" -> [s EXCEPT !.status = "queued"]
                       [] command = "claim" -> [s EXCEPT !.status = "running"]
                       [] command = "register" -> [s EXCEPT !.report = TRUE]
                       [] command = "retire" -> [s EXCEPT !.status = "review", !.report = @ /\ Bug # "retire-erases-report"]
                       [] command = "finish" -> [s EXCEPT !.status = "terminal"]
                       [] command = "accept" -> [s EXCEPT !.followup = "pending"]
                       [] command = "grant" -> [s EXCEPT !.followup = "live"]
                       \* Only an explicit report of non-delivery returns a grant.
                       [] command = "requeue" -> [s EXCEPT !.followup = "pending"]
                       [] command = "settle" -> [s EXCEPT !.followup = "done"]

\* Only committed changes are visible to independent connections. The second
\* connection may retain an old observation, but cannot authorize a write with it.
Observe == /\ observed' = disk
            /\ UNCHANGED <<disk, staged, owner, op, phase, published, accepted, created, grants, registered, settled>>
Begin(w, command) ==
  /\ phase \in {"idle", "response"}
  /\ LET basis == IF Bug = "stale-read" /\ command = "claim" THEN observed ELSE disk
     IN /\ Eligible(basis, command)
        /\ staged' = Apply(basis, command)
  /\ owner' = w /\ op' = command /\ phase' = "staged"
   /\ UNCHANGED <<disk, observed, published, accepted, created, grants, registered, settled>>
Commit ==
  /\ phase = "staged"
  /\ disk' = IF (Bug = "split-acceptance" /\ op = "accept")
                 \/ (Bug = "volatile-report" /\ op = "register") THEN disk ELSE staged
  /\ phase' = "response"
  /\ published' = (published \/ op = "finish")
  /\ accepted' = (accepted \/ op = "accept")
  /\ created' = (created \/ op = "submit")
  /\ grants' = IF op = "claim" THEN grants + 1 ELSE grants
  /\ registered' = (registered \/ op = "register")
  /\ settled' = (settled \/ op = "settle")
  /\ UNCHANGED <<staged, owner, op, observed>>

\* A kill before COMMIT discards staged writes; a kill after COMMIT but before
\* the caller gets its response cannot discard durable writes.
Kill ==
  /\ phase # "idle"
  /\ phase' = "idle" /\ owner' = 0 /\ op' = "none" /\ staged' = Idle
  /\ disk' = IF Bug = "commit-lost" /\ phase = "response" THEN Idle
             ELSE IF Bug = "dirty-durable" /\ phase = "staged" THEN staged ELSE disk
  /\ UNCHANGED <<observed, published, accepted, created, grants, registered, settled>>

Next == Observe \/ Commit \/ Kill
     \/ \E w \in Workers, action \in {"submit", "claim", "register", "retire", "finish", "accept",
                                       "grant", "requeue", "settle"}: Begin(w, action)
Spec == Init /\ [][Next]_vars

AtomicCommit == /\ created = (disk.status # "absent")
                 /\ published = (disk.status = "terminal")
                 /\ accepted = (disk.followup # "none")
                 /\ (disk.followup # "none" => disk.status = "terminal")
NoGrantReplay == grants <= 1
RegistrationSurvives == registered = disk.report
PublicationNeedsReport == disk.status = "terminal" => disk.report
\* A result that was settled as processed is never granted again: pending is
\* only reachable from a live grant, and only by an explicit return.
SettledIsFinal == settled => disk.followup = "done"
================================================================================
