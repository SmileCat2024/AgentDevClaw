---------------------------- MODULE CoderJobThreadDeletion ----------------------------
EXTENDS Naturals, Sequences
CONSTANT Bug
(* The jobs of one recipient thread. `result` says the result exists,
   `processed` that the notification was handled. Every job owes its recipient a
   notification once its result exists, however it was dispatched:
   `--dispatch-only` only means the sender does not wait for it. A thread
   therefore cannot be deleted while a job owes it a notification, or will owe
   one on completion. Admission runs under the recipient thread's write lock,
   the lock under which deletion marks the thread, so no job can follow
   deletion. *)
VARIABLES jobs, deleted
vars == <<jobs, deleted>>
MaxJobs == 2
Init == jobs = <<>> /\ deleted = FALSE

Owes(j) == j.result = 0 \/ j.processed = 0

Submit == /\ ~deleted
          /\ Len(jobs) < MaxJobs
          /\ UNCHANGED <<deleted>>
          /\ jobs' = Append(jobs, [result |-> 0, processed |-> 0])
\* The target keeps executing whatever happens to the recipient.
Complete == \E i \in 1..Len(jobs):
              ((jobs[i].result = 0)
               /\ UNCHANGED <<deleted>>
               /\ (jobs' = [jobs EXCEPT ![i].result = 1]))
Process == \E i \in 1..Len(jobs):
             ((jobs[i].result = 1 /\ jobs[i].processed = 0)
              /\ UNCHANGED <<deleted>>
              /\ (jobs' = [jobs EXCEPT ![i].processed = 1]))
DeleteThread == /\ ~deleted
                 /\ (Bug = "guard-ignores-owed"
                     \/ (\A i \in 1..Len(jobs): ~Owes(jobs[i]))
                     \/ (Bug = "guard-ignores-future"
                         /\ (\A i \in 1..Len(jobs): ~(jobs[i].result = 1 /\ jobs[i].processed = 0))))
                 /\ deleted' = TRUE
                 /\ UNCHANGED <<jobs>>
\* The host keeps reconciling; a deleted recipient simply has no work left.
Pass == UNCHANGED <<jobs, deleted>>
Next == Submit \/ Complete \/ Process \/ DeleteThread \/ Pass
Spec == Init /\ [][Next]_vars

\* Nothing is owed to a thread that no longer exists: the delivery loop never
\* keeps a recipient it cannot reach.
DeletedThreadOwesNothing == deleted => (\A i \in 1..Len(jobs): ~Owes(jobs[i]))
================================================================================
