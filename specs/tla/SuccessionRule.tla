---------------------------- MODULE SuccessionRule ----------------------------
(***************************************************************************)
(* 接续换棒时对「已投递指令」的处置规则：三种规则的对照模型。                    *)
(*                                                                          *)
(*   board      只看看板轮次事件（2026-11-11 引入、11-26 之前的行为）           *)
(*   augmented  看板事件，另加保存记录里的正向证据（竞态修复后的行为）            *)
(*   proposed   保存记录为准：有记录不过问；确实没进入过旧会话则转交；            *)
(*              看板与保存记录矛盾、历史被整体恢复、证据不可读时才记未结清并通知  *)
(*                                                                          *)
(* 单条指令、单个退役棒。只建模与判定相关的状态；不建模指令内容、多条指令之间    *)
(* 的相互影响、换棒事务内部的崩溃。                                          *)
(*                                                                          *)
(* 这是诊断工具，不是产品契约。模型通过不等于生产实现已被证明。                  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Rule, NextRule, Kind, Capable, SnapOK, BoardOK, Marker, NaiveReminder,
          ReminderReceipt, CanResolve, LiveCheck, Evict

VARIABLE phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
          snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
          sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
          outcome, open, notice, handover, closed

(***************************************************************************)
(* 状态的含义                                                                *)
(*   phase       棒的阶段：running 运行中 / stopped 已停机 / committed 已换棒    *)
(*               / aborted 停机时保存失败，换棒中止                            *)
(*   delivered   指令已投递给这一棒（在线程收件箱里是 delivered）               *)
(*   ctx         这条指令的消息此刻在内存上下文里                              *)
(*   tomb        这条指令的消息此刻在截断归档里（用户回退或会话内局部精简）       *)
(*   everEntered 曾被追加进内存上下文（仅模型可见的事实）                       *)
(*   erased     进入之后，上下文被整体恢复到更早的快照（命名检查点、旧格式检查点）*)
(*   rewriteMark 棒上留有「历史被整体恢复」的标记，仅当设计采用 Marker 时才写入     *)
(*   tookOver    指令的回执曾被保存进快照（带身份的输入），即已被可靠接管          *)
(*   processed   有一个包含这条指令的轮次正常结束过                              *)
(*   snapCtx / snapTomb  已落盘快照里的上下文 / 截断归档                         *)
(*   startFly / endFly    轮次开始 / 结束事件已发出、尚未到达看板                *)
(*   startBoard / endBoard 看板已收到对应事件                                  *)
(*   obs*        换棒提交前那一刻读到的证据                                     *)
(*   rule        此刻生效的规则；Upgrade 之后变成 NextRule                       *)
(*   renotice    之后每次自动接续都翻转一次，表示「又通知了一遍」                  *)
(*   open / notice / handover / closed  换棒提交后对这条指令的处置               *)
(***************************************************************************)

IsReminder == Kind = "reminder"
\* 这条输入进入上下文时是否留下逐条身份。提醒类只有设计上补了身份才有。
LeavesReceipt == Capable /\ ((~IsReminder) \/ ReminderReceipt)

vars == <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
          snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
          sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
          outcome, open, notice, handover, closed>>

(***************************************************************************)
(* 分类规则                                                                  *)
(***************************************************************************)
ReceiptVisible == obsRcpt \/ obsTomb
BoardPositive == obsStart \/ obsEnd

UserRule(r) ==
  IF r = "board" THEN
    IF BoardPositive THEN "taken" ELSE "undecidable"
  ELSE IF ~Capable \/ ~SnapOK THEN
    \* 保存记录不可读，或这一棒不带输入身份：只能看轮次结束事件。
    \* 轮次开始事件不算证据：它在保存之前发出，说明不了已接管。
    IF obsEnd THEN "taken" ELSE "undecidable"
  ELSE IF r = "augmented" THEN
    IF (BoardOK /\ ReceiptVisible) \/ BoardPositive THEN "taken" ELSE "undecidable"
  ELSE IF ReceiptVisible THEN "taken"
  ELSE IF BoardPositive \/ ~BoardOK THEN "undecidable"
  ELSE IF Marker /\ rewriteMark THEN "undecidable"
  ELSE "never-entered"

Classify(r) ==
  IF IsReminder /\ ReminderReceipt THEN UserRule(r)
  ELSE IF IsReminder /\ r = "proposed" /\ ~NaiveReminder THEN
    \* 提醒类没有逐条身份：「没有记录」说明不了什么，不能据此转交。
    IF obsEnd THEN "taken" ELSE "undecidable"
  ELSE UserRule(r)

(***************************************************************************)
(* 初态。TLC 计算初态时要求每个变量由「变量 = 值」形式的子式赋值。             *)
(***************************************************************************)
Init ==
  /\ phase = "running"
  /\ rule = Rule
  /\ outcome = "pending"
  /\ delivered = FALSE /\ processed = FALSE
  /\ ctx = FALSE /\ tomb = FALSE /\ everEntered = FALSE /\ erased = FALSE
  /\ rewriteMark = FALSE /\ tookOver = FALSE
  /\ snapCtx = FALSE /\ snapTomb = FALSE
  /\ startFly = FALSE /\ startBoard = FALSE /\ endFly = FALSE /\ endBoard = FALSE
  /\ sampled = FALSE /\ obsStart = FALSE /\ obsEnd = FALSE /\ obsRcpt = FALSE /\ obsTomb = FALSE
  /\ renotice = FALSE /\ open = FALSE /\ notice = FALSE /\ handover = FALSE /\ closed = FALSE

(***************************************************************************)
(* 动作                                                                      *)
(***************************************************************************)
\* 指令投递给这一棒。停机之后到达的指令不属于这一棒。
Deliver ==
  /\ phase = "running" /\ ~delivered
  /\ delivered' = TRUE
  /\ UNCHANGED <<phase, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 运行时领取指令并追加进上下文。领到时若它开启新一轮，会先发出轮次开始事件
\* （早于保存）。回执已被保存过的指令不会被再次领取（确认之后队列里已没有它）。
Append ==
  /\ phase = "running" /\ delivered /\ ~ctx /\ ~tookOver
  /\ \E lead \in BOOLEAN :
        /\ ctx' = TRUE /\ everEntered' = TRUE
        /\ startFly' = (startFly \/ lead)
  /\ UNCHANGED <<phase, delivered, tomb, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, endFly, startBoard, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 保存快照。
Save ==
  /\ phase = "running"
  /\ snapCtx' = (ctx /\ LeavesReceipt) /\ snapTomb' = tomb
  /\ tookOver' = (tookOver \/ (ctx /\ LeavesReceipt))
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark,
                 startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 停机：先做最后一次保存，之后才允许换棒。
Stop ==
  /\ phase = "running" /\ phase' = "stopped"
  /\ snapCtx' = (ctx /\ LeavesReceipt) /\ snapTomb' = tomb
  /\ tookOver' = (tookOver \/ (ctx /\ LeavesReceipt))
  /\ UNCHANGED <<delivered, ctx, tomb, everEntered, erased, rewriteMark,
                 startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 停机时保存失败：换棒中止，不做任何分类。
StopFail ==
  /\ phase = "running" /\ phase' = "aborted"
  /\ UNCHANGED <<delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 轮次开始事件到达看板。换棒之后再到的丢弃。
LandStart ==
  /\ startFly /\ ~startBoard /\ phase # "committed"
  /\ startBoard' = TRUE /\ startFly' = FALSE
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 轮次结束事件（携带本轮消费的指令编号）到达看板。
LandEnd ==
  /\ endFly /\ ~endBoard /\ phase # "committed"
  /\ endBoard' = TRUE /\ endFly' = FALSE
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 一个包含这条指令的轮次正常结束：指令算作已被处理，带其编号的结束事件
\* 进入上报队列。不包含这条指令的轮次结束与判定无关，不建模。
EmitEnd ==
  /\ phase = "running" /\ ctx /\ ~endFly
  /\ endFly' = TRUE /\ processed' = TRUE
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endBoard,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 回退到指定轮次 / 会话内局部精简：截断上下文，被截消息进入归档。
Truncate ==
  /\ phase = "running" /\ ctx
  /\ ctx' = FALSE /\ tomb' = TRUE
  /\ UNCHANGED <<phase, delivered, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 恢复到命名检查点 / 旧格式检查点：上下文整体换成更早的快照，不留归档。
Erase ==
  /\ phase = "running" /\ ctx
  /\ ctx' = FALSE /\ tomb' = FALSE /\ erased' = TRUE
  /\ rewriteMark' = (rewriteMark \/ Marker)
  /\ UNCHANGED <<phase, delivered, everEntered, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 运行时崩溃：内存状态退回最后一次保存的快照。
Crash ==
  /\ phase = "running"
  /\ ctx' = snapCtx /\ tomb' = snapTomb
  /\ UNCHANGED <<phase, delivered, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 看板滚动窗口把事件挤出窗口。
EvictBoard ==
  /\ Evict /\ phase = "running"
  /\ startBoard' = FALSE /\ endBoard' = FALSE
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, endFly, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, open, notice, handover, closed>>

\* 换棒提交前读取证据。此后到达的事件不影响这次判定。
ReadEvidence ==
  /\ phase = "stopped" /\ ~sampled /\ sampled' = TRUE
  /\ obsStart' = (BoardOK /\ startBoard) /\ obsEnd' = (BoardOK /\ endBoard)
  /\ obsRcpt' = (SnapOK /\ snapCtx)
  \* 归档里的消息只有带身份时才能和指令对上号。
  /\ obsTomb' = (SnapOK /\ snapTomb /\ LeavesReceipt)
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 rule, renotice, outcome, open, notice, handover, closed>>

\* 按分类结果处置：已接管，不动；从未进入，转交；其余记未结清并通知。
Apply(cls) ==
  /\ outcome' = cls
  /\ IF cls = "taken" THEN
        /\ open' = FALSE /\ notice' = FALSE /\ handover' = FALSE
     ELSE IF cls = "never-entered" THEN
        /\ open' = FALSE /\ notice' = FALSE /\ handover' = TRUE
     ELSE
        /\ open' = TRUE /\ notice' = TRUE /\ handover' = FALSE

\* 换棒提交。必须先读过证据；仍在途的事件随旧会话退役而丢弃。
Commit ==
  /\ phase = "stopped" /\ sampled
  /\ Apply(Classify(rule))
  /\ phase' = "committed" /\ startFly' = FALSE /\ endFly' = FALSE /\ closed' = FALSE
  /\ UNCHANGED <<delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startBoard, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice>>

\* 之后的接续重新核对仍未结清的记录：证据现在能说清的，就地了结。
Reclassify ==
  /\ phase = "committed" /\ open
  /\ LET cls == Classify(rule) IN
     IF cls = "taken" \/ cls = "never-entered" THEN
        /\ Apply(cls) /\ closed' = TRUE
        /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                      snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                      sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice>>
     ELSE
        UNCHANGED vars

\* 之后的一次自动接续：仍未结清的记录再通知一遍。
AutoSucceed ==
  /\ phase = "committed" /\ open
  /\ renotice' = ~renotice
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule,
                 outcome, open, notice, handover, closed>>

\* 规则升级（部署新规则之后）。
Upgrade ==
  /\ rule = Rule /\ NextRule # Rule
  /\ rule' = NextRule
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, renotice,
                 outcome, open, notice, handover, closed>>

\* 后继模型或用户把这条未结清记录了结。只有设计提供了结清手段时才可能。
Resolve ==
  /\ phase = "committed" /\ open /\ CanResolve
  /\ open' = FALSE /\ closed' = TRUE
  /\ UNCHANGED <<phase, delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
                 snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
                 sampled, obsStart, obsEnd, obsRcpt, obsTomb, rule, renotice,
                 outcome, notice, handover>>

Next == Deliver \/ Append \/ Save \/ Stop \/ StopFail \/ LandStart \/ LandEnd \/ EmitEnd
  \/ Truncate \/ Erase \/ Crash \/ EvictBoard \/ ReadEvidence \/ Commit \/ Reclassify
  \/ AutoSucceed \/ Upgrade \/ Resolve \/ UNCHANGED vars

\* 活性检查用的同构动作：只有 LiveCheck 为真时才可做。TLC 只把规范最外层的
\* 公平性条件当作前提，所以开关做在动作的 enabling 上，而不是包在公式外面。
FairReclassify == LiveCheck /\ Reclassify
FairAutoSucceed == LiveCheck /\ AutoSucceed
FairUpgrade == LiveCheck /\ Upgrade
FairResolve == LiveCheck /\ Resolve

\* LiveCheck 为真时要求：持续可做的了结、重新核对、升级、再次通知，不能永远被跳过。
Spec == Init /\ [][Next]_vars
  /\ WF_vars(FairResolve) /\ WF_vars(FairAutoSucceed)
  /\ WF_vars(FairReclassify) /\ WF_vars(FairUpgrade)

(***************************************************************************)
(* 性质                                                                      *)
(***************************************************************************)
TypeOK ==
  /\ phase \in {"running", "stopped", "committed", "aborted"}
  /\ rule \in {"board", "augmented", "proposed"}
  /\ outcome \in {"pending", "taken", "undecidable", "never-entered"}
  /\ \A v \in {delivered, ctx, tomb, everEntered, erased, rewriteMark, tookOver,
               snapCtx, snapTomb, startFly, startBoard, endFly, endBoard, processed,
               sampled, obsStart, obsEnd, obsRcpt, obsTomb, renotice,
               open, notice, handover, closed} : v \in BOOLEAN

Recorded == snapCtx \/ snapTomb
TookOver == tookOver \/ (~LeavesReceipt /\ processed)

\* 判为「已接管」必须有依据：保存记录里有它，或轮次结束事件已到看板，
\* 或（不留身份的输入）有包含它的轮次结束过。只有轮次开始事件不算。
SoundTaken ==
  outcome = "taken" => (Recorded \/ (obsEnd /\ endBoard) \/ (~LeavesReceipt /\ processed))

\* 证据里已经能看到保存记录的指令，不再通知。
NoNoticeForRecorded == notice => ~ReceiptVisible

\* 已经被可靠接管过的指令，不转交给后继（否则重复执行）。
HandoverOnlyIfNotTakenOver == handover => ~TookOver

\* 转交必须有完整证据：保存记录可读、这一棒带身份、看板可读。
HandoverNeedsFullEvidence == handover => (Capable /\ SnapOK /\ BoardOK)

\* 不留身份的输入若已有轮次处理过它，不再通知。
NoNoticeForProcessed == notice => ~(processed /\ ~LeavesReceipt)

NoCommitWhenStopFailed == phase = "aborted" => outcome = "pending"

\* 活性：未结清记录最终永远不再存在。
EventuallyAlwaysClosed == <>[] (~open)

\* 活性：存量记录在规则升级后的下一次核对中关闭——有保存记录的按已处理关闭。
NoStaleOpenRecorded == <>[] (~(open /\ Recorded))

\* 活性：存量记录里确实从未进入过的，由转交了结。
NoStaleOpenNeverEntered == <>[] (~(open /\ ~everEntered /\ Capable /\ SnapOK /\ BoardOK))
=============================================================================
