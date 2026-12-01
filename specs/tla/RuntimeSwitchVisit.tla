------------------------ MODULE RuntimeSwitchVisit ------------------------
EXTENDS Naturals

CONSTANT Mode
VARIABLES selection, origin, notification, load, activation, violation
vars == <<selection, origin, notification, load, activation, violation>>

Init ==
  /\ selection = [visit |-> 1, switches |-> 1, runtime |-> "A"]
  /\ origin = selection
  /\ notification = "headers" /\ load = "waiting"
  /\ activation = "waiting" /\ violation = "none"

(* A navigation intent can invalidate the visit before a replacement runtime
   becomes available. In that case both runtime identity and switch epoch match. *)
Navigate(runtime, switched) ==
  /\ selection.visit < 3
  /\ selection' = [visit |-> selection.visit + 1,
                   switches |-> selection.switches + IF switched THEN 1 ELSE 0,
                   runtime |-> runtime]
  /\ UNCHANGED <<origin, notification, load, activation, violation>>

Current == selection.visit = origin.visit /\ selection.runtime = origin.runtime

Headers ==
  /\ notification = "headers"
  /\ notification' = IF Current \/ Mode = "runtime-only" THEN "parsing" ELSE "done"
  /\ UNCHANGED <<selection, origin, load, activation, violation>>

Body ==
  /\ notification = "parsing"
  /\ notification' = "done"
  /\ violation' = IF ~Current /\ Mode = "runtime-only" /\ selection.runtime = origin.runtime
                  THEN IF selection.switches >= 3 THEN "stale-aba-notification" ELSE "stale-notification"
                  ELSE violation
  /\ UNCHANGED <<selection, origin, load, activation>>

LoadReturns(success) ==
  /\ load = "waiting"
  /\ LET eligible == Current \/ (Mode = "switch-epoch-only" /\ selection.switches = origin.switches)
     IN /\ load' = IF eligible /\ success THEN "switched"
                   ELSE IF Mode = "resolved-means-success" THEN "switched" ELSE "not-switched"
        /\ violation' = CASE ~Current /\ eligible /\ success -> "stale-finalize"
                           [] ~Current /\ ~success /\ Mode = "alert-on-stale" -> "stale-alert"
                           [] ~Current /\ load' = "switched" -> "false-receipt"
                           [] OTHER -> violation
  /\ UNCHANGED <<selection, origin, notification, activation>>

ActivationReturns(outcome) ==
  /\ activation = "waiting"
  /\ activation' = IF outcome = "handoff" /\ Current THEN "refreshing" ELSE "settled"
  /\ violation' = IF ~Current /\ Mode = "unfenced-activation" THEN "stale-activation" ELSE violation
  /\ UNCHANGED <<selection, origin, notification, load>>

ThreadsRefreshed ==
  /\ activation = "refreshing"
  /\ activation' = "settled"
  /\ violation' = IF ~Current /\ Mode = "unfenced-refresh" THEN "stale-handoff" ELSE violation
  /\ UNCHANGED <<selection, origin, notification, load>>

Next == Headers \/ Body \/ \E ok \in BOOLEAN: LoadReturns(ok)
        \/ \E outcome \in {"success", "handoff"}: ActivationReturns(outcome)
        \/ ThreadsRefreshed
        \/ Navigate(selection.runtime, FALSE)
        \/ \E rt \in {"A", "B"} \ {selection.runtime}: Navigate(rt, TRUE)
        \/ (notification = "done" /\ load # "waiting" /\ activation = "settled" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

NoVisitLeak == violation = "none"
NoABA == violation # "stale-aba-notification"
NoStaleFinalization == violation # "stale-finalize"
NoStaleAlert == violation # "stale-alert"
NoFalseReceipt == violation # "false-receipt"
NoStaleActivation == violation # "stale-activation"
NoStaleHandoff == violation # "stale-handoff"
=============================================================================
