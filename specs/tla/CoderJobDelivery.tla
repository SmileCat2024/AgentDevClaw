-------------------------- MODULE CoderJobDelivery --------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS JobsCount, MaxEpoch, Bug, FairDelivery, FairHandoff
VARIABLES book, host
vars == <<book, host>>
Jobs == 1..JobsCount
Payloads == {"original", "different"}
Results == {"ok", "failed", "cancelled"}
Recipients == {"origin", "other"}

\* Each j models one request key of one dispatch thread; all jobs share one Coder thread.
\* Epochs include process replacement without changing the Session/head generation.
\* Fields prefixed first/ever and bad are history witnesses, not production fields.
Empty == [copies |-> 0, payload |-> "none", firstPayload |-> "none",
  exec |-> "absent", result |-> "none", firstResult |-> "none", claim |-> 0,
  uncertain |-> FALSE, receive |-> "none", owner |-> "none", receiptEpoch |-> 0,
  everAccepted |-> FALSE, runs |-> 0, bad |-> {}]
Init == /\ book = [j \in Jobs |-> Empty]
        /\ host = [executor |-> 1, receiver |-> 1, open |-> TRUE, online |-> TRUE]
Update(j, row) == book' = [book EXCEPT ![j] = row]
Terminal(j) == book[j].result \in Results
Started(j) == book[j].exec \in {"executing", "review"}
ReceiveReady == host.open /\ host.online

Submit(j, p) ==
  /\ book[j].copies = 0
  /\ Update(j, [book[j] EXCEPT !.copies = 1, !.payload = p, !.firstPayload = p, !.exec = "queued"])
  /\ UNCHANGED host
RetrySubmit(j, p) ==
  /\ book[j].copies = 1
  /\ IF Bug = "duplicate-job" /\ book[j].payload = p
        THEN Update(j, [book[j] EXCEPT !.copies = 2])
        ELSE IF Bug = "rewrite-request" /\ book[j].payload # p
                THEN Update(j, [book[j] EXCEPT !.payload = p])
                ELSE UNCHANGED book
  /\ UNCHANGED host
Claim(j) ==
  /\ book[j].exec = "queued"
  /\ Bug = "parallel-jobs" \/ ~\E k \in Jobs : Started(k)
  /\ Update(j, [book[j] EXCEPT !.exec = "executing", !.claim = host.executor])
  /\ UNCHANGED host
Effect(j) ==
  /\ book[j].exec = "executing" /\ ~book[j].uncertain
  /\ Update(j, [book[j] EXCEPT !.uncertain = TRUE]) /\ UNCHANGED host
Checkpoint(j) ==
  /\ book[j].exec = "executing" /\ book[j].uncertain
  /\ Update(j, [book[j] EXCEPT !.uncertain = FALSE]) /\ UNCHANGED host
Handoff ==
  /\ host.executor < MaxEpoch
  /\ \A j \in Jobs : book[j].exec # "executing" \/ ~book[j].uncertain
  /\ host' = [host EXCEPT !.executor = @ + 1]
  /\ book' = [j \in Jobs |-> IF book[j].exec = "executing"
       THEN [book[j] EXCEPT !.claim = host.executor + 1] ELSE book[j]]
CrashExecutor ==
  /\ host.executor < MaxEpoch
  /\ host' = [host EXCEPT !.executor = @ + 1]
  /\ book' = [j \in Jobs |-> IF book[j].exec = "executing"
       THEN IF Bug = "replay-after-crash"
            THEN [book[j] EXCEPT !.exec = "queued", !.claim = 0]
            ELSE [book[j] EXCEPT !.exec = "review", !.claim = 0]
       ELSE book[j]]
Finish(j, epoch, r) ==
  /\ book[j].exec = "executing"
  /\ epoch = book[j].claim \/ (Bug = "stale-executor" /\ epoch < host.executor)
  /\ Update(j, [book[j] EXCEPT !.exec = "terminal", !.result = r, !.firstResult = r,
       !.bad = IF epoch = host.executor THEN @ ELSE @ \cup {"executor"}])
  /\ UNCHANGED host
StopQueued(j) ==
  /\ book[j].exec = "queued"
  /\ Update(j, [book[j] EXCEPT !.exec = "terminal", !.result = "cancelled", !.firstResult = "cancelled"])
  /\ UNCHANGED host
RetryFinish(j, epoch, r) ==
  /\ Terminal(j) /\ book[j].claim = epoch
  /\ IF Bug = "overwrite-result" /\ book[j].result # r
        THEN Update(j, [book[j] EXCEPT !.result = r]) ELSE UNCHANGED book
  /\ UNCHANGED host
PrunePendingResult(j) ==
  /\ Bug = "prune-pending" /\ Terminal(j) /\ ~book[j].everAccepted
  /\ Update(j, [book[j] EXCEPT !.result = "none"]) /\ UNCHANGED host

\* No wake signal in the correct model. The durable row predates all discovery.
Accept(j, target, epoch) ==
  /\ Terminal(j) /\ book[j].receive = "none" /\ ReceiveReady /\ Bug # "signal-only"
  /\ target = "origin" \/ Bug = "wrong-recipient"
  /\ epoch = host.receiver \/ (Bug = "stale-receiver" /\ epoch < host.receiver)
  /\ Update(j, [book[j] EXCEPT !.receive = IF Bug = "split-receipt" THEN "orphan" ELSE "ready",
       !.owner = target, !.everAccepted = TRUE, !.receiptEpoch = epoch,
       !.bad = IF epoch = host.receiver THEN @ ELSE @ \cup {"receiver"}])
  /\ UNCHANGED host
AcceptCurrent(j) == Accept(j, "origin", host.receiver)
StartFollowup(j) ==
  /\ book[j].receive = "ready" /\ ReceiveReady
  /\ ~\E k \in Jobs : book[k].receive = "running"
  /\ Update(j, [book[j] EXCEPT !.receive = "running", !.runs = @ + 1]) /\ UNCHANGED host
FinishFollowup(j, epoch) ==
  /\ book[j].receive = "running"
  /\ epoch = host.receiver \/ (Bug = "stale-followup" /\ epoch < host.receiver)
  /\ Update(j, [book[j] EXCEPT !.receive = "handled",
       !.bad = IF epoch = host.receiver THEN @ ELSE @ \cup {"receiver"}]) /\ UNCHANGED host
ChangeReceiver(crashed) ==
  /\ host.receiver < MaxEpoch
  /\ host' = [host EXCEPT !.receiver = @ + 1]
  /\ book' = [j \in Jobs |->
       IF book[j].receive = "running" THEN
         [book[j] EXCEPT !.receive = IF Bug = "replay-followup" /\ crashed THEN "ready" ELSE "review"]
        ELSE book[j]]
SettleFollowup(j) == \E e \in 1..host.receiver : FinishFollowup(j, e)
PauseOrResume == host' = [host EXCEPT !.open = ~@] /\ UNCHANGED book
DisconnectOrConnect == host' = [host EXCEPT !.online = ~@] /\ UNCHANGED book

Next == \/ \E j \in Jobs : Claim(j) \/ Effect(j) \/ Checkpoint(j) \/ StopQueued(j)
                          \/ PrunePendingResult(j) \/ StartFollowup(j)
        \/ \E j \in Jobs, p \in Payloads : Submit(j, p) \/ RetrySubmit(j, p)
        \/ \E j \in Jobs, e \in 1..host.executor, r \in Results : Finish(j, e, r) \/ RetryFinish(j, e, r)
        \/ \E j \in Jobs, e \in 1..host.receiver, target \in Recipients : Accept(j, target, e)
        \/ \E j \in Jobs : SettleFollowup(j)
        \/ Handoff \/ CrashExecutor \/ ChangeReceiver(TRUE) \/ ChangeReceiver(FALSE)
        \/ PauseOrResume \/ DisconnectOrConnect
Spec == Init /\ [][Next]_vars
        /\ (FairDelivery => (\A j \in Jobs : WF_vars(AcceptCurrent(j)) /\ WF_vars(StartFollowup(j))))
        /\ (FairHandoff => (\A j \in Jobs : WF_vars(SettleFollowup(j))))

TypeOK == /\ host.executor \in 1..MaxEpoch /\ host.receiver \in 1..MaxEpoch
          /\ host.open \in BOOLEAN /\ host.online \in BOOLEAN
          /\ book \in [Jobs -> [copies : 0..2, payload : Payloads \cup {"none"}, firstPayload : Payloads \cup {"none"},
               exec : {"absent", "queued", "executing", "review", "terminal"},
               result : Results \cup {"none"}, firstResult : Results \cup {"none"}, claim : 0..MaxEpoch,
               uncertain : BOOLEAN, receive : {"none", "orphan", "ready", "running", "handled", "review"},
               owner : Recipients \cup {"none"}, receiptEpoch : 0..MaxEpoch, everAccepted : BOOLEAN,
               runs : 0..MaxEpoch, bad : SUBSET {"executor", "receiver"}]]
OneJobPerRequest == \A j \in Jobs : book[j].copies <= 1 /\ book[j].payload = book[j].firstPayload
OneActiveOnThread == Cardinality({j \in Jobs : Started(j)}) <= 1
OnlyCurrentExecutor == \A j \in Jobs : /\ "executor" \notin book[j].bad
  /\ (book[j].exec = "executing" => book[j].claim = host.executor)
NoUncertainReplay == \A j \in Jobs : book[j].exec = "queued" => ~book[j].uncertain
TerminalIsImmutable == \A j \in Jobs : book[j].result = book[j].firstResult
OnlyCurrentRecipient == \A j \in Jobs : /\ "receiver" \notin book[j].bad
  /\ (book[j].everAccepted => book[j].owner = "origin")
NoLostResult == \A j \in Jobs :
  /\ (Terminal(j) <=> book[j].exec = "terminal")
  /\ IF book[j].everAccepted
        THEN Terminal(j) /\ book[j].receive \in {"ready", "running", "handled", "review"}
        ELSE book[j].receive = "none"
AtMostOneAutomaticFollowup == \A j \in Jobs : book[j].runs <= 1
\* Acceptance and the notice hand-off are independent of a busy receiver: the
\* notice joins the session input at its next step boundary. The recipient holds
\* one grant at a time, so a later notice waits for the earlier hand-off to
\* settle; delivery is bounded in the implementation, which is what FairHandoff
\* stands for.
EventuallyAccepts == (<>[]ReceiveReady) => (\A j \in Jobs : Terminal(j) ~> book[j].everAccepted)
EventuallyResumes == EventuallyAccepts /\ ((<>[]ReceiveReady) => (\A j \in Jobs :
  (book[j].receive = "ready") ~> (book[j].runs > 0)))
=============================================================================
