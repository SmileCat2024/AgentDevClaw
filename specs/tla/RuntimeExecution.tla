------------------------ MODULE RuntimeExecution ------------------------
EXTENDS Naturals, FiniteSets

CONSTANT Mode
Tools == {"read/a", "read/b"}  \* distinct calls of the same tool name
LivePhases == {"between", "waiting", "thinking", "writing", "toolargs",
               "retry", "batch", "stopping"}
OrdinaryOutcomes == {"done", "failed", "suspended", "continued"}
Outcomes == OrdinaryOutcomes \cup {"cancelled"}
RequestPhases == {"waiting", "thinking", "writing", "toolargs"}
NoStop == 0

VARIABLES turn, phase, attempt, requestActive, usedBatch, pending, running, settled, reported, stop, acceptedStop
vars == <<turn, phase, attempt, requestActive, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

Init ==
  /\ turn = 0 /\ phase = "idle" /\ attempt = 0 /\ usedBatch = FALSE /\ requestActive = FALSE
  /\ pending = {} /\ running = {} /\ settled = {} /\ reported = {}
  /\ stop = NoStop /\ acceptedStop = NoStop

StartTurn ==
  /\ turn < 2 /\ phase \notin LivePhases
  /\ turn' = turn + 1 /\ phase' = "between" /\ attempt' = 0 /\ usedBatch' = FALSE /\ requestActive' = FALSE
  /\ pending' = {} /\ running' = {} /\ settled' = {} /\ reported' = {}
  /\ acceptedStop' = NoStop /\ UNCHANGED stop

StartRequest ==
  /\ phase \in {"between", "retry"} /\ attempt < 2
  /\ phase' = "waiting" /\ attempt' = attempt + 1 /\ requestActive' = TRUE
  /\ UNCHANGED <<turn, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

Stream ==
  /\ phase \in RequestPhases
  /\ phase' \in {"thinking", "writing", "toolargs"}
  /\ UNCHANGED <<turn, attempt, requestActive, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

RequestEnds(p) ==
  /\ phase \in RequestPhases
  /\ p # "retry" \/ attempt < 2
  /\ phase' = p /\ requestActive' = FALSE
  /\ UNCHANGED <<turn, attempt, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

OpenBatch ==
  /\ phase = "between" /\ attempt > 0 /\ ~usedBatch
  /\ phase' = "batch" /\ usedBatch' = TRUE /\ pending' = Tools
  /\ UNCHANGED <<turn, attempt, requestActive, running, settled, reported, stop, acceptedStop>>

StartTool(t) ==
  /\ phase = "batch" /\ t \in pending
  /\ pending' = pending \ {t} /\ running' = running \cup {t}
  /\ UNCHANGED <<turn, phase, attempt, requestActive, usedBatch, settled, reported, stop, acceptedStop>>

SettleTool(t) ==
  /\ phase \in {"batch", "stopping"} /\ t \in running
  /\ running' = running \ {t} /\ settled' = settled \cup {t}
  /\ UNCHANGED <<turn, phase, attempt, requestActive, usedBatch, pending, reported, stop, acceptedStop>>

SkipTool(t) ==
  /\ phase = "batch" /\ t \in pending
  /\ pending' = pending \ {t} /\ settled' = settled \cup {t}
  /\ UNCHANGED <<turn, phase, attempt, requestActive, usedBatch, running, reported, stop, acceptedStop>>

PublishResult(t) ==
  /\ t \in settled \ reported /\ reported' = reported \cup {t}
  /\ UNCHANGED <<turn, phase, attempt, requestActive, usedBatch, pending, running, settled, stop, acceptedStop>>

CloseBatch ==
  /\ phase = "batch" /\ pending = {} /\ running = {}
  /\ phase' = "between"
  /\ UNCHANGED <<turn, attempt, requestActive, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

SendStop ==
  /\ phase \in LivePhases \ {"stopping"} /\ stop = NoStop /\ stop' = turn
  /\ UNCHANGED <<turn, phase, attempt, requestActive, usedBatch, pending, running, settled, reported, acceptedStop>>

LoseStop ==
  /\ stop # NoStop /\ stop' = NoStop
  /\ UNCHANGED <<turn, phase, attempt, requestActive, usedBatch, pending, running, settled, reported, acceptedStop>>

ReceiveStop ==
  /\ stop # NoStop /\ stop' = NoStop
  /\ IF phase \in LivePhases \ {"stopping"} /\ (stop = turn \/ Mode = "untargeted-stop")
     THEN /\ phase' = "stopping" /\ pending' = {} /\ settled' = settled \cup pending /\ acceptedStop' = stop
     ELSE UNCHANGED <<phase, pending, settled, acceptedStop>>
  /\ UNCHANGED <<turn, attempt, requestActive, usedBatch, running, reported>>

SettleRequestOnStop ==
  /\ phase = "stopping" /\ requestActive /\ requestActive' = FALSE
  /\ UNCHANGED <<turn, phase, attempt, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

Finish(p) ==
  /\ IF phase = "stopping"
     THEN p = "cancelled" /\ ((running = {} /\ ~requestActive) \/ Mode = "stop-ack-is-finish")
     ELSE phase = "between" /\ p \in OrdinaryOutcomes
  /\ phase' = p
  /\ UNCHANGED <<turn, attempt, requestActive, usedBatch, pending, running, settled, reported, stop, acceptedStop>>

Next ==
  \/ StartTurn \/ StartRequest \/ Stream \/ OpenBatch \/ CloseBatch
  \/ SendStop \/ ReceiveStop \/ LoseStop \/ SettleRequestOnStop
  \/ \E p \in {"between", "retry"}: RequestEnds(p)
  \/ \E t \in Tools: StartTool(t) \/ SettleTool(t) \/ SkipTool(t) \/ PublishResult(t)
  \/ \E p \in Outcomes: Finish(p)
  \/ UNCHANGED vars

DisplayedTools ==
  IF Mode = "transcript-is-execution" THEN running \cup ((settled \ reported) \cap Tools)
  ELSE IF Mode = "tool-name-is-identity" /\ Cardinality(running) > 1 THEN {CHOOSE t \in running: TRUE}
  ELSE running

DisplayedPhase ==
  IF Mode = "idle-gap-is-model-wait" /\ turn > 0 /\ phase = "between" THEN "waiting"
  ELSE phase

ToolIdentity == DisplayedTools = running
BatchAccounting ==
  /\ pending \cap running = {} /\ pending \cap settled = {} /\ running \cap settled = {}
  /\ reported \subseteq settled
  /\ pending \cup running \cup settled = (IF usedBatch THEN Tools ELSE {})
NoEarlyTerminal == phase \in Outcomes => running = {} /\ pending = {} /\ ~requestActive
StopsOwnTurn == acceptedStop # NoStop => acceptedStop = turn
WaitingForRequest == DisplayedPhase \in RequestPhases => requestActive /\ running = {} /\ pending = {}
StopEventuallySettles == (phase = "stopping") ~> (phase # "stopping")

Spec == Init /\ [][Next]_vars
  /\ (\A t \in Tools: WF_vars(SettleTool(t)))
  /\ WF_vars(SettleRequestOnStop) /\ WF_vars(Finish("cancelled"))
=========================================================================
