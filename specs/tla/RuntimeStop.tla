--------------------------- MODULE RuntimeStop ---------------------------
EXTENDS Naturals
CONSTANT Mode
Items == {"before", "after"}
VARIABLES turn, phase, admitted, cut, queue, decision, observed, affected
vars == <<turn, phase, admitted, cut, queue, decision, observed, affected>>

Init == /\ turn = 1 /\ phase = "segment1" /\ admitted = FALSE
        /\ cut = {} /\ queue = [i \in Items |-> IF i = "before" THEN "queued" ELSE "absent"]
        /\ decision = "none" /\ observed = "unknown" /\ affected = 0

\* One immutable operation targets logical turn 1. The cut stands for
\* the subdomain's durable, ordered acceptance point, not network delivery.
Admit == /\ ~admitted /\ admitted' = TRUE
         /\ turn = 1 /\ phase \in {"segment1", "between", "segment2"}
         /\ cut' = {i \in Items : queue[i] \in {"queued", "claimed"}}
         /\ queue' = [i \in Items |-> IF i \in cut' THEN "cancelled" ELSE queue[i]]
         /\ UNCHANGED <<turn, phase, decision, observed, affected>>
NewInput == /\ admitted /\ queue["after"] = "absent"
            /\ queue' = [queue EXCEPT !["after"] = "queued"]
            /\ UNCHANGED <<turn, phase, admitted, cut, decision, observed, affected>>
Claim(i) == /\ queue[i] = "queued" /\ queue' = [queue EXCEPT ![i] = "claimed"]
            /\ UNCHANGED <<turn, phase, admitted, cut, decision, observed, affected>>
Ack(i) == /\ queue[i] = "claimed" \/ (Mode = "ack-revives-cancelled" /\ queue[i] = "cancelled")
          /\ queue' = [queue EXCEPT ![i] = "consumed"]
          /\ UNCHANGED <<turn, phase, admitted, cut, decision, observed, affected>>
Duplicate == /\ admitted /\ Mode = "retry-expands-cut"
             /\ queue["after"] \in {"queued", "claimed"}
             /\ queue' = [queue EXCEPT !["after"] = "cancelled"]
             /\ UNCHANGED <<turn, phase, admitted, cut, decision, observed, affected>>

Advance == /\ phase \in {"segment1", "between", "segment2"}
           /\ phase' = CASE phase = "segment1" -> "between"
                        [] phase = "between" -> "segment2"
                        [] OTHER -> "completed"
           /\ UNCHANGED <<turn, admitted, cut, queue, decision, observed, affected>>
NewTurn == /\ phase \in {"completed", "cancelled"} /\ turn = 1
           /\ turn' = 2 /\ phase' = "segment1"
           /\ UNCHANGED <<admitted, cut, queue, decision, observed, affected>>
Receive == /\ admitted /\ decision = "none"
           /\ LET matches == (turn = 1 \/ Mode = "retarget")
                           /\ phase \in {"segment1", "between", "segment2"}
                           /\ (Mode # "segment-is-turn" \/ phase # "between")
              IN /\ decision' = IF matches THEN "accepted" ELSE "stale"
                 /\ affected' = IF matches THEN turn ELSE 0
                 /\ phase' = IF matches THEN "stopping" ELSE phase
           /\ UNCHANGED <<turn, admitted, cut, queue, observed>>
Settle == /\ phase = "stopping" /\ phase' = "cancelled"
          /\ UNCHANGED <<turn, admitted, cut, queue, decision, observed, affected>>
\* Reading a receipt by operation ID is independent from reading current
\* execution (possibly now a different turn); no receipt implies unknown.
ReadReceipt == /\ admitted /\ observed' = IF decision # "none" THEN decision
                               ELSE IF Mode = "timeout-is-rejection" THEN "stale" ELSE "unknown"
               /\ UNCHANGED <<turn, phase, admitted, cut, queue, decision, affected>>
Next == Admit \/ NewInput \/ Duplicate \/ Advance \/ NewTurn \/ Receive \/ Settle \/ ReadReceipt
        \/ (\E i \in Items : Claim(i) \/ Ack(i)) \/ UNCHANGED vars

Scoped == affected \in {0, 1}
CutStable == \A i \in Items : (i \in cut => queue[i] = "cancelled")
                            /\ (queue[i] = "cancelled" => i \in cut)
ReceiptSound == observed = "unknown" \/ observed = decision
BetweenSegmentsStoppable == ~(decision = "stale" /\ turn = 1 /\ phase = "between")
ReportedPhase == IF Mode = "segment-end-is-turn-end" /\ phase = "between" THEN "completed" ELSE phase
NoEarlyFinish == ReportedPhase \in {"completed", "cancelled"} => phase \in {"completed", "cancelled"}
ReceiptsConverge == (decision # "none") ~> (observed = decision)
Spec == Init /\ [][Next]_vars /\ WF_vars(ReadReceipt)
==========================================================================
