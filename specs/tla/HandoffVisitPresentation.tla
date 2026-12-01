--------------------- MODULE HandoffVisitPresentation ---------------------
(***************************************************************************)
(* The manual handoff ledger belongs to the thread; what the header shows  *)
(* belongs to the visit that submitted the operation, or adopted it while  *)
(* it was still live. A visit that opens the thread later never inherits  *)
(* a settled outcome; it adopts an operation in flight or paused and      *)
(* re-reads the same one. Mode selects the rule under test.                *)
(***************************************************************************)
EXTENDS Naturals

CONSTANT Mode

VARIABLES op, opVisit, visit, opened, shown, settledVisit
vars == <<op, opVisit, visit, opened, shown, settledVisit>>

Live == {"running", "paused"}
Settled == {"ok", "failed"}
Outcomes == {"ok", "failed", "paused"}

Init ==
  /\ op = "none" /\ opVisit = 0
  /\ visit = 0 /\ opened = 0
  /\ shown = "none" /\ settledVisit = 0

\* The header shows the operation exactly when it is this visit's.
ReadPresentation ==
  /\ shown' = IF op # "none" /\ opVisit = visit /\ visit # 0 THEN op ELSE "none"
  /\ UNCHANGED <<op, opVisit, visit, opened, settledVisit>>

\* Opening the thread is a new visit. Live state follows the thread; a settled
\* outcome does not, unless the rule under test inherits it.
OpenVisit ==
  /\ visit = 0 /\ opened < 3
  /\ visit' = opened + 1
  /\ opened' = opened + 1
  /\ opVisit' = IF (op = "running" /\ Mode # "no-adoption")
                   \/ (op = "paused" /\ Mode # "no-adoption" /\ Mode # "no-paused-adoption")
                   \/ Mode = "inherit-settled"
                THEN visit' ELSE opVisit
  /\ shown' = IF op # "none" /\ opVisit' = visit' THEN op ELSE "none"
  /\ UNCHANGED <<op, settledVisit>>

CloseVisit ==
  /\ visit # 0
  /\ visit' = 0
  /\ shown' = "none"
  /\ UNCHANGED <<op, opVisit, opened, settledVisit>>

Submit ==
  /\ visit # 0 /\ op \notin Live
  /\ op' = "running" /\ opVisit' = visit /\ shown' = "running" /\ settledVisit' = 0
  /\ UNCHANGED <<visit, opened>>

\* The operation settles on the authority's schedule, whether or not the
\* submitting visit is still open. Only that visit sees it settle.
Settle(r) ==
  /\ op = "running" /\ r \in Outcomes
  /\ op' = r
  /\ shown' = IF opVisit = visit THEN r ELSE shown
  /\ settledVisit' = IF r \in Settled THEN opened ELSE 0
  /\ UNCHANGED <<opVisit, visit, opened>>

Next == ReadPresentation \/ OpenVisit \/ CloseVisit \/ Submit \/ (\E r \in Outcomes: Settle(r))
        \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

\* A settled outcome is shown only inside the visit that observed it settle.
SettledOutcomeBelongsToItsVisit == shown \in Settled => opVisit = visit /\ settledVisit = visit
\* While the thread's operation is in flight, the open visit sees it.
LiveOperationVisible == op = "running" /\ visit # 0 => shown = "running"
\* An operation whose outcome is unconfirmed is checked by the visit that opens the thread.
PausedOperationAdopted == op = "paused" /\ visit # 0 => opVisit = visit
=============================================================================
