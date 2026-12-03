-------------------------- MODULE CoderJobReportOrigin -------------------------
CONSTANT Bug
VARIABLES pending, queued, ordinaryBusy, initial, report
vars == <<pending, queued, ordinaryBusy, initial, report>>
Works == {"owned", "foreign"}

\* The same runtime can contain a prior ordinary task before a job is granted.
Init == /\ pending \in {{"foreign"}, {"owned", "foreign"}}
        /\ queued = {} /\ ordinaryBusy = FALSE /\ initial = TRUE /\ report = "none"
Waiting == IF Bug = "session-snapshot-is-ownership" THEN pending ELSE pending \cap {"owned"}
FinishInitial == /\ initial /\ ~ordinaryBusy
                 /\ initial' = FALSE
                 /\ report' = IF Waiting = {} /\ ~("owned" \in queued) THEN "initial" ELSE "none"
                 /\ UNCHANGED <<pending, queued, ordinaryBusy>>
FinishShell(w) == /\ w \in pending
                 /\ pending' = pending \ {w} /\ queued' = queued \cup {w}
                 /\ UNCHANGED <<ordinaryBusy, initial, report>>
StartOrdinary == /\ ~initial /\ ~ordinaryBusy /\ ordinaryBusy' = TRUE
                 /\ UNCHANGED <<pending, queued, initial, report>>
FinishOrdinary == /\ ordinaryBusy /\ ordinaryBusy' = FALSE
                  /\ queued' = queued \ {"foreign"}
                  /\ report' = IF report = "none" /\ Waiting = {} /\ "foreign" \in queued
                                      /\ Bug = "session-snapshot-is-ownership"
                                THEN "ordinary" ELSE report
                  /\ UNCHANGED <<pending, initial>>
FinishOwned == /\ ~initial /\ ~ordinaryBusy /\ "owned" \in queued
               /\ queued' = queued \ {"owned"}
               /\ report' = IF report = "none" THEN "owned" ELSE report
               /\ UNCHANGED <<pending, ordinaryBusy, initial>>
Next == FinishInitial \/ StartOrdinary \/ FinishOrdinary \/ FinishOwned
        \/ (\E w \in Works : FinishShell(w))
Spec == Init /\ [][Next]_vars /\ WF_vars(FinishInitial) /\ WF_vars(FinishOrdinary)
        /\ SF_vars(FinishOwned)
ReportBelongsToJob == report \in {"none", "initial", "owned"}
OwnedWakeCanFinish == ("owned" \in queued) ~> (report = "owned")
===============================================================================
