-------------------------- MODULE SessionInputReplay --------------------------
EXTENDS Integers, FiniteSets
CONSTANT Mode

Sessions == 1..2
Keys == 1..2
Bodies == 1..2
Submissions == Sessions \X Keys \X Bodies
Empty == [key |-> 0, body |-> 0, state |-> "absent"]
VARIABLE s
vars == <<s>>

Init == s = [seq |-> [a \in Sessions |-> 0],
             rows |-> [a \in Sessions |-> [i \in Keys |-> Empty]],
             cut |-> [a \in Sessions |-> 0], stopped |-> {},
             ready |-> TRUE, up |-> TRUE, replaced |-> FALSE, fault |-> "none"]

Prior(a, k) == CHOOSE i \in Keys : s.rows[a][i].key = k
Known(a, k) == \E i \in Keys : s.rows[a][i].key = k
Duplicate(a, k, b) == s.rows[a][Prior(a, k)].body = b

Submit(a, k, b) ==
  /\ s.up
  /\ IF Known(a, k) /\ Mode # "lose-key" THEN
       IF ~s.ready /\ Mode = "gate-first" THEN
         s' = [s EXCEPT !.fault = "forgot-receipt"]
       ELSE IF ~Duplicate(a, k, b) /\ Mode = "overwrite" THEN
         s' = [s EXCEPT !.rows[a][Prior(a, k)].body = b, !.fault = "overwrote-body"]
       ELSE UNCHANGED s
     ELSE IF s.ready /\ s.seq[a] < 2 THEN
       LET i == s.seq[a] + 1 IN
         s' = [s EXCEPT !.seq[a] = i,
                        !.rows[a][i] = [key |-> k, body |-> b, state |-> "pending"]]
     ELSE UNCHANGED s

Stop(a) ==
  /\ s.up /\ a \notin s.stopped
  /\ s' = [s EXCEPT !.stopped = @ \cup {a}, !.cut[a] = s.seq[a],
                     !.rows[a] = [i \in Keys |->
                       IF @[i].state = "pending" THEN [@[i] EXCEPT !.state = "cancelled"] ELSE @[i]]]
Consume(a, i) ==
  /\ s.up /\ s.ready /\ s.rows[a][i].state = "pending"
  /\ s' = [s EXCEPT !.rows[a][i].state = "consumed"]

Next == (\E p \in Submissions : Submit(p[1], p[2], p[3]))
     \/ (\E a \in Sessions : Stop(a) \/ (\E i \in Keys : Consume(a, i)))
     \/ (s.up /\ s' = [s EXCEPT !.up = FALSE])
     \/ (~s.up /\ s' = [s EXCEPT !.up = TRUE])
     \/ (s.up /\ s' = [s EXCEPT !.ready = ~@])
     \/ (s.up /\ ~s.replaced /\ s' = [s EXCEPT !.replaced = TRUE, !.ready = FALSE])

Spec == Init /\ [][Next]_vars

OneAdmissionPerKey == \A a \in Sessions, k \in Keys :
  Cardinality({i \in Keys : s.rows[a][i].key = k}) <= 1
StopCutDoesNotRevive == \A a \in s.stopped : \A i \in 1..s.cut[a] :
  s.rows[a][i].state \in {"cancelled", "consumed"}
ReceiptBeforeNewInputGate == s.fault # "forgot-receipt"
DifferentBodyDoesNotOverwrite == s.fault # "overwrote-body"
=============================================================================
