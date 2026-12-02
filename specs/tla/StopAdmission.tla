--------------------------- MODULE StopAdmission ---------------------------
EXTENDS Integers
CONSTANTS Mode, InputCase

\* One conversation and one operation fixed to (owner=1, turn=1).
\* Check cross-lane safety, reminder exemption, and receipt liveness separately.
Inputs == CASE InputCase = "cross-lane" -> {"thread", "direct"}
            [] InputCase = "reminder" -> {"direct", "reminder"}
            [] OTHER -> {}
Waiting == {"pending", "consumed", "cancelled"}
Active == {"segment", "between"}
Replied == {"claimed", "ended", "retired"}
VARIABLE s
vars == <<s>>

Init == s = [seq |-> 0, order |-> [i \in Inputs |-> 0], cut |-> -1,
  targetSet |-> {}, verdict |-> [i \in Inputs |-> "absent"],
  copy |-> [i \in Inputs |-> "none"], staged |-> {}, used |-> {},
  usedAt |-> [i \in Inputs |-> 0], owner |-> 1, turn |-> 1, phase |-> "segment",
  up |-> TRUE, crashed |-> FALSE, decision |-> "none", view |-> "unknown", affected |-> 0,
  targetOutcome |-> "none", observedOutcome |-> "unknown"]

Append(i) ==
  /\ s.order[i] = 0
  /\ s' = [s EXCEPT !.seq = @ + 1, !.order[i] = s.seq + 1, !.verdict[i] = "pending",
                    !.copy[i] = IF i = "direct" THEN "arbiter" ELSE "inbox"]

Eligible(i) == i # "reminder" /\ s.verdict[i] = "pending"
Admit ==
  /\ s.cut = -1 /\ s.owner = 1 /\ s.turn = 1 /\ s.phase \in Active
  /\ LET targets == {i \in Inputs : Eligible(i)} IN
     s' = [s EXCEPT !.cut = s.seq, !.targetSet = targets,
       !.verdict = [i \in Inputs |-> IF i \in targets /\ (Mode # "viewer-only" \/ s.copy[i] = "viewer")
                                    THEN "cancelled" ELSE @[i]]]
Retry ==
  /\ s.cut >= 0 /\ Mode = "retry-resweeps"
  /\ \E i \in Inputs : Eligible(i) /\ s' = [s EXCEPT !.verdict[i] = "cancelled"]

\* A copied offer may arrive after cancellation; it cannot claim or consume.
Send(i) ==
  /\ s.copy[i] = "inbox" /\ s.verdict[i] = "pending"
           /\ s' = [s EXCEPT !.copy[i] = "wire"]
Deliver(i) ==
  /\ s.copy[i] = "wire" /\ s' = [s EXCEPT !.copy[i] = "viewer"]
Claim(i) ==
  /\ s.up /\ s.copy[i] \in {"viewer", "arbiter"}
  /\ s.verdict[i] = "pending" /\ s' = [s EXCEPT !.copy[i] = "leased"]
Prepare(i) ==
  /\ s.up /\ s.copy[i] = "leased" /\ i \notin s.staged
  /\ s' = [s EXCEPT !.staged = @ \cup {i}]
Gate(i) == i = "reminder" \/ s.cut = -1 \/ s.order[i] <= s.cut \/ s.turn # 1
Ack(i) ==
  /\ s.up /\ s.phase \in Active /\ s.copy[i] = "leased" /\ i \in s.staged
  /\ (s.verdict[i] = "pending" \/ (Mode = "late-ack-wins" /\ s.verdict[i] = "cancelled"))
  /\ (Gate(i) \/ Mode = "skip-turn-gate")
  /\ s' = [s EXCEPT !.verdict[i] = "consumed", !.copy[i] = "acked"]

Use(i) ==
  /\ s.up /\ s.phase \in Active /\ i \in s.staged /\ i \notin s.used
  /\ (s.verdict[i] = "consumed" \/ (Mode = "snapshot-authorizes" /\ s.crashed))
  /\ (Gate(i) \/ Mode = "skip-turn-gate")
  /\ s' = [s EXCEPT !.used = @ \cup {i}, !.usedAt[i] = IF s.cut >= 0 THEN s.turn ELSE 0]

Crash ==
  /\ s.up /\ ~s.crashed
  /\ s' = [s EXCEPT !.up = FALSE, !.crashed = TRUE,
           !.decision = IF Mode = "volatile-receipt" THEN "none" ELSE @]
Recover ==
  /\ ~s.up
  /\ s' = [s EXCEPT !.up = TRUE,
           !.copy = [i \in Inputs |-> IF @[i] = "leased" THEN "viewer" ELSE @[i]]]
\* Crash/recover here represents host reachability and the loss of local leases,
\* not proof that the runtime was replaced. Replace is separate positive fencing.
Between ==
  /\ s.up /\ s.phase = "segment" /\ s' = [s EXCEPT !.phase = "between"]
Continue ==
  /\ s.up /\ s.phase = "between" /\ s' = [s EXCEPT !.phase = "segment"]
NaturalEnd ==
  /\ s.up /\ s.phase \in Active
  /\ s' = [s EXCEPT !.phase = "ended", !.targetOutcome = IF s.turn = 1 THEN "natural" ELSE @]
Settle ==
  /\ s.up /\ s.phase = "stopping"
  /\ s' = [s EXCEPT !.phase = "cancelled", !.targetOutcome = IF s.turn = 1 THEN "cancelled" ELSE @]
NextTurn ==
  /\ s.up /\ s.turn = 1 /\ s.phase \in {"ended", "cancelled"}
  /\ s' = [s EXCEPT !.turn = 2, !.phase = "segment"]
Replace ==
  /\ s.owner = 1 /\ s' = [s EXCEPT !.owner = 2, !.turn = 2, !.phase = "segment",
    !.targetOutcome = IF @ = "none" THEN "retired" ELSE @,
    !.copy = [i \in Inputs |-> IF @[i] = "leased" THEN "viewer" ELSE @[i]]]
Dispatch ==
  /\ s.cut >= 0 /\ s.up /\ s.decision = "none"
  /\ (Mode # "forget-pending" \/ ~s.crashed)
  /\ LET matches == ((s.owner = 1 /\ s.turn = 1) \/ Mode = "retarget") /\ s.phase \in Active IN
     s' = [s EXCEPT !.decision = IF matches THEN "claimed" ELSE IF s.owner = 2 THEN "retired" ELSE "ended",
                    !.affected = IF matches THEN s.turn ELSE @,
                    !.phase = IF matches THEN "stopping" ELSE @]
Read ==
  /\ s.cut >= 0 /\ s.up
  /\ s' = [s EXCEPT !.view = IF s.decision # "none" THEN s.decision
                            ELSE IF Mode = "unknown-is-ended" THEN "ended" ELSE @,
       !.observedOutcome = IF s.targetOutcome # "none" THEN s.targetOutcome
                           ELSE IF Mode = "claim-is-cancel" /\ s.decision = "claimed" THEN "cancelled" ELSE @]
Next == Admit \/ Retry \/ Crash \/ Recover \/ Between \/ Continue \/ NaturalEnd \/ Settle \/ NextTurn \/ Replace
        \/ Dispatch \/ Read \/ (\E i \in Inputs : Append(i) \/ Send(i) \/ Deliver(i) \/ Claim(i) \/ Prepare(i) \/ Ack(i) \/ Use(i))
        \/ UNCHANGED vars \* Finite test inputs may be exhausted; liveness is checked separately.
Spec == Init /\ [][Next]_vars /\ WF_vars(Recover) /\ WF_vars(Dispatch) /\ WF_vars(Read) /\ WF_vars(Settle)

TypeOK ==
  /\ s.seq \in 0..3 /\ s.cut \in (-1)..3 /\ s.order \in [Inputs -> 0..3]
  /\ s.verdict \in [Inputs -> (Waiting \cup {"absent"})] /\ s.staged \subseteq Inputs /\ s.used \subseteq Inputs
  /\ s.copy \in [Inputs -> {"none", "inbox", "wire", "viewer", "arbiter", "leased", "acked"}]
  /\ s.owner \in 1..2 /\ s.turn \in 1..2 /\ s.affected \in 0..2
  /\ s.decision \in (Replied \cup {"none"}) /\ s.view \in (Replied \cup {"unknown"})
  /\ s.targetOutcome \in {"none", "natural", "cancelled", "retired"}
CutCoverage == \A i \in Inputs : (s.verdict[i] = "cancelled") <=> i \in s.targetSet
UseRequiresAck == \A i \in s.used : s.verdict[i] = "consumed"
NewInputWaits == \A i \in (Inputs \ {"reminder"}) :
  s.cut >= 0 /\ s.order[i] > s.cut =>
    (i \in s.used => s.usedAt[i] = 2) /\ (s.turn = 1 => s.verdict[i] # "consumed")
Scoped == s.affected # 2
ReceiptTruth == s.view = "unknown" \/ s.view = s.decision
OutcomeTruth == s.observedOutcome = "unknown" \/ s.observedOutcome = s.targetOutcome
EventuallyReadable == (s.cut >= 0) ~> (s.view \in Replied)
EventuallySettles == (s.phase = "stopping") ~> (s.phase # "stopping")
EventuallyOutcome == (s.cut >= 0 /\ s.targetOutcome # "none") ~> (s.observedOutcome = s.targetOutcome)
=============================================================================
