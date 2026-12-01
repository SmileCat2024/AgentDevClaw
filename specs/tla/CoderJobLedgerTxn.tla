-------------------------- MODULE CoderJobLedgerTxn --------------------------
EXTENDS Naturals
CONSTANT Bug
VARIABLES disk, staged, owner, op, observed, phase, published, accepted, created, grants
vars == <<disk, staged, owner, op, observed, phase, published, accepted, created, grants>>
Workers == {1, 2}
Idle == [status |-> "absent", followup |-> FALSE]
Init == /\ disk = Idle /\ staged = Idle /\ observed = Idle
        /\ owner = 0 /\ op = "none" /\ phase = "idle"
        /\ published = FALSE /\ accepted = FALSE /\ created = FALSE /\ grants = 0

Eligible(s, command) == CASE command = "submit" -> s.status = "absent"
                         [] command = "claim" -> s.status = "queued"
                         [] command = "finish" -> s.status = "running"
                         [] command = "accept" -> s.status = "terminal" /\ ~s.followup
Apply(s, command) == CASE command = "submit" -> [s EXCEPT !.status = "queued"]
                      [] command = "claim" -> [s EXCEPT !.status = "running"]
                      [] command = "finish" -> [s EXCEPT !.status = "terminal"]
                      [] command = "accept" -> [s EXCEPT !.followup = TRUE]

\* Only committed changes are visible to independent connections. The second
\* connection may retain an old observation, but cannot authorize a write with it.
Observe == /\ observed' = disk
           /\ UNCHANGED <<disk, staged, owner, op, phase, published, accepted, created, grants>>
Begin(w, command) ==
  /\ phase \in {"idle", "response"}
  /\ LET basis == IF Bug = "stale-read" /\ command = "claim" THEN observed ELSE disk
     IN /\ Eligible(basis, command)
        /\ staged' = Apply(basis, command)
  /\ owner' = w /\ op' = command /\ phase' = "staged"
  /\ UNCHANGED <<disk, observed, published, accepted, created, grants>>
Commit ==
  /\ phase = "staged"
  /\ disk' = IF Bug = "split-acceptance" /\ op = "accept" THEN disk ELSE staged
  /\ phase' = "response"
  /\ published' = (published \/ op = "finish")
  /\ accepted' = (accepted \/ op = "accept")
  /\ created' = (created \/ op = "submit")
  /\ grants' = IF op = "claim" THEN grants + 1 ELSE grants
  /\ UNCHANGED <<staged, owner, op, observed>>

\* A kill before COMMIT discards staged writes; a kill after COMMIT but before
\* the caller gets its response cannot discard durable writes.
Kill ==
  /\ phase # "idle"
  /\ phase' = "idle" /\ owner' = 0 /\ op' = "none" /\ staged' = Idle
  /\ disk' = IF Bug = "commit-lost" /\ phase = "response" THEN Idle
             ELSE IF Bug = "dirty-durable" /\ phase = "staged" THEN staged ELSE disk
  /\ UNCHANGED <<observed, published, accepted, created, grants>>

Next == Observe \/ Commit \/ Kill
     \/ \E w \in Workers, action \in {"submit", "claim", "finish", "accept"}: Begin(w, action)
Spec == Init /\ [][Next]_vars

AtomicCommit == /\ created = (disk.status # "absent")
                /\ published = (disk.status = "terminal")
                /\ accepted = disk.followup
                /\ (disk.followup => disk.status = "terminal")
NoGrantReplay == grants <= 1
=============================================================================
