--------------------------- MODULE StopProtocol ---------------------------
EXTENDS Naturals
CONSTANTS StalePolicy, Mode

\* One conversation, two distinct stop keys and two ordered ordinary inputs.
\* 1 is the observed original turn; 2 is its next turn on the same instance;
\* 3 is a turn on a replacement instance/head. No token is ever reused.
Ops == 1..2
Inputs == 1..2
Turns == 1..3
EmptyOp == [target |-> 0, cut |-> 0, admission |-> "none", handoff |-> "none"]
EmptyInput == [copy |-> "none", lease |-> 0, staged |-> 0, consumed |-> 0,
               cancelled |-> 0, use |-> "none"]
VARIABLE s
vars == <<s>>

Init == s = [host |-> "up", turn |-> 1, phase |-> "segment",
  end |-> [t \in Turns |-> "none"], winner |-> 0,
  seq |-> 0, input |-> [i \in Inputs |-> EmptyInput],
  op |-> [o \in Ops |-> EmptyOp], seen |-> {}, terminalSeen |-> {},
  retriedBeforeSecond |-> FALSE, reminder |-> "queued"]

Online == s.host # "down"
Open == s.phase \in {"segment", "between"}
Live == Open \/ s.phase = "stopping"
OriginalBinding(t) == (t = 3) = (s.turn = 3)
TargetLive(t) == t = s.turn /\ Live
QueuePending(i) == i <= s.seq /\ s.input[i].consumed = 0 /\ s.input[i].cancelled = 0
Eligible(i) == QueuePending(i)
HasIntent == \E o \in Ops : s.op[o].admission = "stop" /\ s.op[o].target = s.turn
CutBlocks(i) == \E o \in Ops : s.op[o].admission = "stop" /\ s.op[o].target = s.turn /\ s.op[o].cut < i

\* Input IDs abstract the persistent admission order, not queue positions.
\* First goes through Inbox and an in-flight Viewer offer; second may have
\* its local copy in Arbiter. Both still require the same durable grant.
Append ==
  /\ Online /\ s.seq < 2
  /\ s' = [s EXCEPT !.seq = @ + 1, !.input[s.seq + 1].copy = IF s.seq = 0 THEN "inbox" ELSE "arbiter"]
Offer ==
  /\ Online /\ QueuePending(1) /\ s.input[1].copy = "inbox"
  /\ s' = [s EXCEPT !.input[1].copy = "wire"]
DeliverOffer ==
  /\ s.input[1].copy = "wire"
  /\ s' = [s EXCEPT !.input[1].copy = "viewer"]
Claim(i) ==
  /\ Online /\ Open /\ QueuePending(i)
  /\ s.input[i].copy \in {"viewer", "arbiter"} /\ s.input[i].lease # s.turn
  /\ s' = [s EXCEPT !.input[i].lease = s.turn]
Stage(i) ==
  /\ Open /\ QueuePending(i) /\ s.input[i].lease = s.turn /\ s.input[i].staged # s.turn
  /\ s' = [s EXCEPT !.input[i].staged = s.turn]
Confirm(i) ==
  /\ Online /\ Open /\ s.input[i].staged # 0 /\ s.input[i].consumed = 0
  /\ (s.input[i].cancelled = 0 \/ Mode = "late-ack")
  /\ ((s.input[i].staged = s.turn /\ s.input[i].lease = s.turn) \/ Mode = "stale-lease")
  /\ (~CutBlocks(i) \/ Mode = "old-turn-injection")
  /\ \A j \in 1..(i-1) : ~QueuePending(j)
  /\ s' = [s EXCEPT !.input[i].consumed = s.turn, !.input[i].cancelled = 0,
                    !.input[i].lease = 0, !.input[i].copy = "none"]
Use(i) ==
  /\ Online /\ Open /\ s.input[i].staged # 0 /\ s.input[i].use = "none"
  /\ (s.input[i].consumed = s.turn \/ Mode = "trust-snapshot")
  /\ s' = [s EXCEPT !.input[i].use = "used"]
ResolveUncertain(i) ==
  /\ Online /\ s.input[i].consumed # 0 /\ s.input[i].consumed # s.turn /\ s.input[i].use = "none"
  /\ s' = [s EXCEPT !.input[i].use = "review"]
UseReminder ==
  /\ Online /\ Open /\ s.reminder = "queued"
  /\ s' = [s EXCEPT !.reminder = "used"]

Admission(t) == IF TargetLive(t) THEN "stop"
                ELSE IF StalePolicy = "queue-only" /\ OriginalBinding(t) /\ s.end[t] = "natural"
                     THEN "queue-only" ELSE "no-change"
CancelAt(o) == [i \in Inputs |->
  IF Eligible(i) /\ (Mode # "viewer-only" \/ s.input[i].copy = "viewer")
  THEN [s.input[i] EXCEPT !.cancelled = o] ELSE s.input[i]]
Submit(o, t) ==
  /\ Online /\ s.op[o].target = 0
  /\ IF o = 1 THEN t = 1 ELSE s.op[1].target # 0 /\ t = s.turn
  /\ LET admission == Admission(t) IN
       s' = [s EXCEPT !.op[o] = [target |-> t, cut |-> IF admission = "no-change" THEN 0 ELSE s.seq,
                                 admission |-> admission, handoff |-> "none"],
                      !.input = IF admission # "no-change" THEN CancelAt(o) ELSE @,
                      !.reminder = IF Mode = "cancel-reminder" /\ admission # "no-change" /\ @ = "queued"
                                   THEN "cancelled" ELSE @]
\* Repeat and conflicting requests are actual protocol branches. Their
\* return values are derived from the original record, never by re-admission.
RetryResult(o, t) == [conflict |-> s.op[o].target # t, original |-> s.op[o]]
Retry(o, t) ==
  /\ Online /\ s.op[o].target # 0
  /\ IF RetryResult(o, t).conflict THEN
       IF Mode = "rewrite-key" THEN s' = [s EXCEPT !.op[o].target = t] ELSE UNCHANGED vars
     ELSE IF Mode = "resweep" /\ s.op[o].admission # "no-change" THEN
       s' = [s EXCEPT !.input = CancelAt(o), !.seen = @ \cup {o}]
     ELSE IF o = 1 /\ s.op[2].target = 0 /\ s.seq = 2 /\ s.op[1].cut = 1 THEN
       s' = [s EXCEPT !.retriedBeforeSecond = TRUE]
     ELSE UNCHANGED vars

\* Durable intent and delivery are separate. This models the receiver
\* committing the decision with its turn gate, before any positive reply.
Dispatch(o) ==
  /\ Online /\ s.op[o].admission = "stop" /\ s.op[o].handoff = "none"
  /\ (Mode # "lose-outbox" \/ s.host # "restored")
  /\ LET t == s.op[o].target
         hit == TargetLive(t) \/ (Mode = "retarget" /\ Live)
         disposition == IF hit THEN (IF Open THEN "accepted" ELSE "joined")
                        ELSE IF s.end[t] # "none" THEN s.end[t] ELSE "retired"
     IN s' = [s EXCEPT !.op[o].handoff = disposition,
                       !.phase = IF hit THEN "stopping" ELSE @,
                       !.winner = IF hit /\ Open THEN o ELSE @,
                       !.terminalSeen = IF Mode = "ack-is-terminal" /\ hit THEN @ \cup {o} ELSE @]

Between == Open /\ s.phase = "segment" /\ s' = [s EXCEPT !.phase = "between"]
Continue ==
  /\ Online /\ s.phase = "between" /\ (~HasIntent \/ Mode = "ignore-segment-gate")
  /\ s' = [s EXCEPT !.phase = "segment"]
NaturalEnd ==
  /\ Online /\ Open
  /\ s' = [s EXCEPT !.end[s.turn] = "natural", !.phase = "ended"]
Settle ==
  /\ Online /\ s.phase = "stopping"
  /\ s' = [s EXCEPT !.end[s.turn] = "cancelled", !.phase = "ended", !.winner = 0]
Advance ==
  /\ Online /\ s.turn = 1 /\ s.phase = "ended"
  /\ s' = [s EXCEPT !.turn = 2, !.phase = "segment"]
Replace ==
  /\ Online /\ s.turn # 3
  /\ s' = [s EXCEPT !.end[s.turn] = IF Live THEN "retired" ELSE @,
                    !.turn = 3, !.phase = "segment", !.winner = 0]
Crash ==
  /\ s.host = "up"
  /\ s' = [s EXCEPT !.host = "down",
                   !.op = IF Mode = "volatile-decision" THEN
                     [o \in Ops |-> [s.op[o] EXCEPT !.handoff = "none"]] ELSE @]
Recover == s.host = "down" /\ s' = [s EXCEPT !.host = "restored"]

Receipt(o) == [admission |-> s.op[o].admission, handoff |-> s.op[o].handoff, outcome |-> s.end[s.op[o].target]]
\* A read is not a broadcast: no response is modeled by delaying Observe.
\* Receipt snapshots are reconstructible from durable facts after reconnect.
Observe(o) ==
  /\ Online /\ s.op[o].target # 0
  /\ (s.op[o].admission # "stop" \/ s.op[o].handoff # "none")
  /\ LET receipt == Receipt(o) IN
     s' = [s EXCEPT !.seen = @ \cup {o},
          !.terminalSeen = IF receipt.outcome # "none" THEN @ \cup {o} ELSE @]

Next == Append \/ Offer \/ DeliverOffer \/ Between \/ Continue \/ NaturalEnd \/ Settle \/ Advance
        \/ Replace \/ Crash \/ Recover \/ UseReminder
        \/ (\E i \in Inputs : Claim(i) \/ Stage(i) \/ Confirm(i) \/ Use(i) \/ ResolveUncertain(i))
        \/ (\E o \in Ops : Observe(o) \/ Dispatch(o) \/ (\E t \in {1, s.turn} : Submit(o, t) \/ Retry(o, t)))
        \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Recover) /\ WF_vars(Settle)
  /\ (\A o \in Ops : WF_vars(Dispatch(o)) /\ WF_vars(Observe(o)))

\* Independent audit checks: immutable requests, exact new cut, and grants
\* tied to the lease/snapshot of the receiving turn even after handoff.
CutAttribution == \A i \in Inputs : s.input[i].cancelled # 0 =>
  LET row == s.op[s.input[i].cancelled] IN
    i <= row.cut /\ row.admission \in {"stop", "queue-only"} /\ s.input[i].consumed = 0
Executable == \A i \in Inputs : s.input[i].use = "used" => s.input[i].consumed # 0
OwnTurn == s.winner # 0 => s.op[s.winner].target = s.turn /\ s.op[s.winner].handoff = "accepted"
ReminderSurvives == s.reminder \in {"queued", "used"}
TerminalTruth == \A o \in s.terminalSeen : s.op[o].target # 0 /\ s.end[s.op[o].target] # "none"
DecisionRecoverable == s.winner # 0 => s.op[s.winner].handoff = "accepted"
NoOldInjection == \A i \in Inputs : s.input[i].consumed # 0 =>
  \A o \in Ops : s.op[o].admission = "stop" /\ s.op[o].target = s.input[i].consumed => i <= s.op[o].cut

ImmutableStep == \A o \in Ops : s.op[o].target # 0 =>
  /\ s'.op[o].target = s.op[o].target /\ s'.op[o].cut = s.op[o].cut
  /\ s'.op[o].admission = s.op[o].admission
  /\ (s.op[o].handoff # "none" => s'.op[o].handoff = s.op[o].handoff)
ExactCutStep == \A o \in Ops : s.op[o].target = 0 /\ s'.op[o].target # 0 =>
  \A i \in Inputs : (s'.input[i].cancelled = o) <=> (s'.op[o].admission # "no-change" /\ Eligible(i))
GrantStep == \A i \in Inputs : s.input[i].consumed = 0 /\ s'.input[i].consumed # 0 =>
  s.input[i].cancelled = 0 /\ s.input[i].lease = s.turn /\ s.input[i].staged = s.turn
SegmentStep == (s.phase = "between" /\ HasIntent /\ s'.turn = s.turn) => s'.phase # "segment"
Immutable == [][ImmutableStep]_vars
ExactCut == [][ExactCutStep]_vars
GrantFenced == [][GrantStep]_vars
SegmentFenced == [][SegmentStep]_vars
EventuallyReadable == \A o \in Ops : (s.op[o].target # 0) ~> (o \in s.seen /\ (s.op[o].admission # "stop" \/ s.op[o].handoff # "none"))
EventuallySettled == (s.phase = "stopping") ~> (s.phase # "stopping")
EventuallyOutcome == \A o \in Ops :
  (s.op[o].target # 0 /\ s.end[s.op[o].target] # "none") ~> (o \in s.terminalSeen)

\* Negated reachability checks keep essential compositions from being vacuous.
NoOverlapWitness == ~(s.host = "restored" /\ s.turn = 3 /\ s.op[1].cut = 1 /\ s.op[2].cut = 2
  /\ s.retriedBeforeSecond /\ s.op[1].target = 1 /\ s.op[2].target = 1
  /\ s.input[1].cancelled = 1 /\ s.input[2].cancelled = 2 /\ s.seen = Ops)
NoOldStagedWitness == ~(s.host = "restored" /\ s.turn = 3 /\ s.input[1].staged = 1
  /\ s.input[1].cancelled # 0 /\ s.input[2].use = "used")
NoStalePolicyWitness == ~(s.end[1] = "natural" /\ s.turn = 2 /\ s.op[1].target = 1
  /\ s.op[1].admission = (IF StalePolicy = "queue-only" THEN "queue-only" ELSE "no-change")
  /\ s.seq = 1 /\ s.input[1].cancelled = (IF StalePolicy = "queue-only" THEN 1 ELSE 0))
=============================================================================
