---------------------------- MODULE SuccessionTransaction ----------------------------
(***************************************************************************)
(* Transactional succession: proposed counterpart of                       *)
(* RetirementRecovery.tla (stop old runtime before commit).                *)
(* Flow: Begin (barrier) -> Freeze (stop leasing, drain leases, save       *)
(* confirmed; no close) -> Ready -> Commit (advance head + revoke old      *)
(* execution right in one step) -> Close (best effort).                   *)
(* Abort: discard successor, unfreeze, converge barrier, arm the fuse.     *)
(* Purpose: relate ordering constraints to invariants. Not a production    *)
(* correctness proof.                                                       *)
(* Status: PROPOSED design, not implemented, pending product ruling (see   *)
(* docs/investigations/2026-12-13-transactional-thread-succession.md).     *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS FenceBeforeCommit, FreezeWaitsForLease, AbortMode, StopFails,
          FreezeSurvivesCrash, RecoverUnfreezes, RecoverDiscards,
          RetryPolicy, FailBudget, Fairness,
          AssumeLeaseSettles, AssumeHostWakesHead

VARIABLE s

Successors == {"none", "preparing", "ready", "committed", "discarded"}

Init ==
  s = [head |-> 1, status |-> "open", barrier |-> FALSE, committed |-> FALSE,
    revoked |-> FALSE, succ |-> "none",
    oldAlive |-> TRUE, oldFrozen |-> FALSE, closeTried |-> FALSE, closePending |-> FALSE,
    queuedOld |-> TRUE, leased |-> FALSE,
    pending |-> TRUE, fuse |-> FALSE, begins |-> 0, humans |-> 0, failCount |-> 0,
    failing |-> FALSE, aborting |-> FALSE, crashed |-> FALSE, recovered |-> FALSE,
    vStale |-> FALSE, vRace |-> FALSE]

vars == <<s>>

(* Succession starts: raise the barrier. After a failure (fuse armed) only a
   human input can start another attempt. *)
Begin ==
  /\ ~s.crashed
  /\ ~s.barrier
  /\ ~s.committed
  /\ s.succ \in {"none", "discarded"}
  /\ s.oldAlive
  /\ (RetryPolicy = "auto" \/ ~s.fuse)
  /\ s' = [s EXCEPT !.status = "rotating", !.barrier = TRUE, !.succ = "preparing", !.begins = @ + 1]

(* The server leases an input already delivered to the old generation.
   Server rules: a frozen generation is not leased to; a revoked generation
   is not leased to. Freezing is cooperative on the runtime, so only these
   server-side rules count as the fence. *)
Lease ==
  /\ ~s.crashed
  /\ s.oldAlive
  /\ s.queuedOld
  /\ ~s.leased
  /\ ~s.oldFrozen
  /\ (~FenceBeforeCommit \/ ~s.revoked)
  /\ s' = [s EXCEPT !.leased = TRUE]

(* The old runtime actually consumes a leased input; may be delayed arbitrarily. *)
Consume ==
  /\ ~s.crashed
  /\ s.leased
  /\ s' = [s EXCEPT !.leased = FALSE, !.queuedOld = FALSE,
           !.vStale = @ \/ s.committed, !.vRace = @ \/ s.oldFrozen]

(* Freeze: stop leasing, wait for outstanding leases, save and confirm. No close.
   Only the transactional flow has a freeze; the contrast without a fence is
   today's route, where nothing freezes the old runtime. *)
Freeze ==
  /\ ~s.crashed
  /\ FenceBeforeCommit
  /\ ~s.failing
  /\ ~s.aborting
  /\ s.barrier
  /\ s.oldAlive
  /\ ~s.oldFrozen
  /\ (FreezeWaitsForLease => ~s.leased)
  /\ s' = [s EXCEPT !.oldFrozen = TRUE]

(* Successor prepared. In the transactional flow this is only after the
   snapshot is confirmed (frozen). *)
Ready ==
  /\ ~s.crashed
  /\ ~s.failing
  /\ ~s.aborting
  /\ s.barrier
  /\ s.succ = "preparing"
  /\ (~FenceBeforeCommit \/ s.oldFrozen)
  /\ s' = [s EXCEPT !.succ = "ready"]

(* Commit: advance head, revoke the old generation's execution right, clear
   the barrier, in one step. *)
Commit ==
  /\ ~s.crashed
  /\ ~s.failing
  /\ ~s.aborting
  /\ s.barrier
  /\ s.succ = "ready"
  /\ (~FenceBeforeCommit \/ s.oldFrozen)
  /\ s' = [s EXCEPT !.head = 2, !.committed = TRUE, !.barrier = FALSE, !.status = "open",
           !.succ = "committed", !.revoked = FenceBeforeCommit,
           !.closePending = FenceBeforeCommit]

(* Physical close after commit. Failure only means the resource is not
   reclaimed; a visible not-yet-isolated signal remains. *)
Close ==
  /\ ~s.crashed
  /\ s.committed
  /\ s.oldAlive
  /\ ~s.closeTried
  /\ s' = [s EXCEPT !.closeTried = TRUE, !.oldAlive = StopFails,
           !.closePending = StopFails, !.oldFrozen = StopFails /\ s.oldFrozen]

(* Generation phase fails (transform / successor start / readiness).
   atomic: the whole abort happens in this step. *)
Fail ==
  /\ ~s.crashed
  /\ s.barrier
  /\ ~s.committed
  /\ ~s.failing
  /\ ~s.aborting
  /\ s.failCount < FailBudget
  /\ IF AbortMode = "atomic"
       THEN s' = [s EXCEPT !.failCount = @ + 1, !.status = "rotation_failed", !.barrier = FALSE,
                  !.succ = "discarded", !.oldFrozen = FALSE, !.fuse = TRUE]
       ELSE s' = [s EXCEPT !.failCount = @ + 1, !.failing = TRUE]

AbortDiscard ==
  /\ ~s.crashed
  /\ s.barrier
  /\ ~s.committed
  /\ (s.failing \/ s.aborting)
  /\ s.succ # "discarded"
  /\ s' = [s EXCEPT !.succ = "discarded"]

AbortUnfreeze ==
  /\ ~s.crashed
  /\ (s.failing \/ s.aborting)
  /\ s.oldFrozen
  /\ s' = [s EXCEPT !.oldFrozen = FALSE]

(* ordered: the barrier is converged only after the successor is discarded
   and the old runtime is unfrozen. *)
AbortFinish ==
  /\ ~s.crashed
  /\ AbortMode = "ordered"
  /\ s.barrier
  /\ ~s.committed
  /\ s.failing
  /\ s.succ = "discarded"
  /\ ~s.oldFrozen
  /\ s' = [s EXCEPT !.status = "rotation_failed", !.barrier = FALSE, !.fuse = TRUE, !.failing = FALSE]

(* barrier-first (contrast): converge the barrier first, tidy up later.
   A crash in between leaves nobody responsible for the rest. *)
AbortHeadFirst ==
  /\ ~s.crashed
  /\ AbortMode = "barrier-first"
  /\ s.barrier
  /\ ~s.committed
  /\ s.failing
  /\ s' = [s EXCEPT !.status = "rotation_failed", !.barrier = FALSE, !.fuse = TRUE,
           !.failing = FALSE, !.aborting = TRUE]

(* A human input is the handover boundary: it releases the fuse; if the local
   runtime is gone, opening the session wakes it. *)
HumanInput ==
  /\ ~s.crashed
  /\ s.fuse
  /\ ~s.barrier
  /\ ~s.oldFrozen
  /\ s' = [s EXCEPT !.fuse = FALSE, !.oldAlive = TRUE, !.humans = @ + 1]

(* Existing host behaviour: delivering a pending input wakes a head runtime
   that is not in place (ensureHeadRuntime). *)
Wake ==
  /\ ~s.crashed
  /\ ~s.oldAlive
  /\ ~s.committed
  /\ s.pending
  /\ s' = [s EXCEPT !.oldAlive = TRUE]

Deliver ==
  /\ ~s.crashed
  /\ s.pending
  /\ ~s.barrier
  /\ (s.head = 2 \/ (s.oldAlive /\ ~s.oldFrozen))
  /\ s' = [s EXCEPT !.pending = FALSE]

(* Host crash. A local child exits with the host; a remote / container
   runtime and its frozen state may survive. *)
Crash ==
  /\ ~s.crashed
  /\ ~s.recovered
  /\ s' = [s EXCEPT !.crashed = TRUE,
           !.oldAlive = FreezeSurvivesCrash /\ s.oldAlive,
           !.oldFrozen = FreezeSurvivesCrash /\ s.oldFrozen,
           !.leased = FreezeSurvivesCrash /\ s.leased,
           !.closePending = FreezeSurvivesCrash /\ s.closePending,
           !.failing = FALSE, !.aborting = FALSE, !.closeTried = FALSE]

(* Restart convergence: a barrier still standing is finished as a failure. *)
Recover ==
  /\ s.crashed
  /\ s' = [s EXCEPT !.crashed = FALSE, !.recovered = TRUE, !.closeTried = FALSE,
           !.status = IF s.barrier /\ ~s.committed THEN "rotation_failed" ELSE s.status,
           !.barrier = IF s.barrier /\ ~s.committed THEN FALSE ELSE s.barrier,
           !.fuse = IF s.barrier /\ ~s.committed THEN TRUE ELSE s.fuse,
           !.oldFrozen = IF RecoverUnfreezes THEN FALSE ELSE s.oldFrozen,
           !.succ = IF RecoverDiscards /\ ~s.committed /\ s.succ \notin {"none", "discarded"}
                      THEN "discarded" ELSE s.succ]

Next == Begin \/ Lease \/ Consume \/ Freeze \/ Ready \/ Commit \/ Close
  \/ Fail \/ AbortDiscard \/ AbortUnfreeze \/ AbortFinish \/ AbortHeadFirst
  \/ HumanInput \/ Wake \/ Deliver \/ Crash \/ Recover \/ UNCHANGED vars

(* Fairness assumptions: the protocol's own steps are fair; additionally an
   in-flight lease eventually settles and the host eventually wakes a missing
   head runtime. Each assumption can be switched off as a contrast. *)
Progress == Begin \/ Freeze \/ Ready \/ Commit \/ Close
  \/ Fail \/ AbortDiscard \/ AbortUnfreeze \/ AbortFinish \/ AbortHeadFirst
  \/ HumanInput \/ Deliver \/ Recover
  \/ (AssumeLeaseSettles /\ Consume)
  \/ (AssumeHostWakesHead /\ Wake)

Spec == Init /\ [][Next]_vars /\ (Fairness => WF_vars(Progress))

TypeOK ==
  /\ s.head \in 1..2
  /\ s.status \in {"open", "rotating", "rotation_failed"}
  /\ s.succ \in Successors
  /\ s.begins \in Nat
  /\ s.humans \in Nat
  /\ s.failCount \in Nat

CommittedHeadStable == ~s.committed \/ (s.head = 2 /\ s.status = "open" /\ s.succ = "committed" /\ ~s.barrier /\ s.revoked = FenceBeforeCommit)

NoConsumeAfterCommit == ~s.vStale
NoConsumeAfterSave == ~s.vRace

(* A successor is either the committed current session or does not exist. *)
NoSuccessorWithoutCommit ==
  (~s.barrier /\ ~s.committed) => s.succ \in {"none", "discarded"}

(* A frozen runtime only exists while a succession is in progress, or after
   commit while it awaits close. *)
NoStuckFreeze == s.oldFrozen => (s.barrier \/ (s.revoked /\ s.oldAlive))

CloseSignalConsistent == (s.revoked /\ s.committed /\ s.oldAlive) = s.closePending

RetryHumanThrottled == s.begins <= 1 + s.humans

EventuallyDelivered == s.pending ~> ~s.pending

FreezeReleased == (~s.revoked /\ s.oldFrozen) ~> (~s.oldFrozen \/ s.revoked)
=============================================================================
