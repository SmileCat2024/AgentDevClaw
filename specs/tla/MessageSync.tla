----------------------------- MODULE MessageSync -----------------------------
EXTENDS Naturals, Sequences
CONSTANT Mode, Recovery, DropAllowed
VARIABLES history, dirty, notice, req, late, shown, visit, focused, online, frozen
vars == <<history, dirty, notice, req, late, shown, visit, focused, online, frozen>>
NoReply == [version |-> 0, keep |-> 0, tail |-> <<>>]
NoReq == [visit |-> 0, base |-> 0, reply |-> NoReply, active |-> FALSE]
NoView == [version |-> 0, body |-> <<>>, visit |-> 0]
Current == history[Len(history)]
Latest == Len(history)

\* history includes oracle-only data. The proposed service need only keep
\* the current body and enough change metadata to prove a reusable prefix.
Authority(body, epoch, seq) == [body |-> body, epoch |-> epoch, seq |-> seq]
Init ==
  /\ history = <<Authority(<<0, 0>>, 0, 0)>>
  /\ shown = [version |-> 1, body |-> Current.body, visit |-> 0]
  /\ visit = 0 /\ focused = TRUE /\ online = TRUE /\ frozen = FALSE
  /\ dirty = FALSE /\ notice = FALSE /\ req = NoReq /\ late = NoReq

Publish(body, restart) ==
  /\ ~frozen /\ Latest < 3
  /\ restart \/ body # Current.body
  /\ history' = Append(history, Authority(body, IF restart THEN Current.epoch + 1 ELSE Current.epoch,
                                           IF restart THEN 0 ELSE Current.seq + 1))
  /\ notice' = TRUE
  /\ UNCHANGED <<dirty, req, late, shown, visit, focused, online, frozen>>
Freeze == /\ ~frozen /\ frozen' = TRUE /\ UNCHANGED <<history, dirty, notice, req, late, shown, visit, focused, online>>
Link == /\ online' = ~online /\ dirty' = (dirty \/ (Recovery /\ focused /\ ~online))
        /\ UNCHANGED <<history, notice, req, late, shown, visit, focused, frozen>>
Navigate ==
  /\ visit < 2 /\ visit' = visit + 1 /\ focused' = ~focused
  /\ shown' = NoView /\ dirty' = ~focused
  /\ UNCHANGED <<history, notice, req, late, online, frozen>>
Notify == /\ online /\ notice /\ notice' = FALSE /\ dirty' = (dirty \/ focused)
          /\ UNCHANGED <<history, req, late, shown, visit, focused, online, frozen>>
Drop == /\ DropAllowed /\ notice /\ notice' = FALSE
        /\ UNCHANGED <<history, dirty, req, late, shown, visit, focused, online, frozen>>
Tick == /\ Recovery /\ online /\ focused /\ ~dirty /\ dirty' = TRUE
        /\ UNCHANGED <<history, notice, req, late, shown, visit, focused, online, frozen>>
Send ==
  /\ online /\ focused /\ dirty /\ ~req.active
  /\ req' = [visit |-> visit, base |-> shown.version, reply |-> NoReply, active |-> TRUE]
  /\ dirty' = FALSE
  /\ UNCHANGED <<history, notice, late, shown, visit, focused, online, frozen>>

\* Two message slots distinguish an intact prefix from a mixed-version body.
\* One retained transition exercises expiry; cross-version composition is
\* checked independently by the companion fast-check experiment.
Read ==
  /\ online /\ req.active /\ req.reply = NoReply
  /\ LET b == req.base
         reusable == IF b = 0 THEN FALSE ELSE history[b].epoch = Current.epoch /\ Latest-b <= 1
         reuseV == IF b = 0 THEN FALSE ELSE history[b].seq = Current.seq
         prefix == IF b = 0 THEN FALSE ELSE history[b].body[1] = Current.body[1]
         keep == CASE Mode = "seq-only" /\ reuseV -> 2
                   [] reusable /\ b = Latest -> 2
                   [] reusable /\ prefix -> 1
                   [] OTHER -> 0
     IN req' = [req EXCEPT !.reply = [version |-> Latest, keep |-> keep,
                                     tail |-> IF keep = 2 THEN <<>> ELSE SubSeq(Current.body,keep+1,2)]]
  /\ UNCHANGED <<history, dirty, notice, late, shown, visit, focused, online, frozen>>
Apply(r) ==
  LET authorized == focused /\ (r.visit = visit \/ Mode = "runtime-only")
      b == shown.version
      accept == authorized /\ (r.reply.keep = 0 \/ b = r.base) /\ r.reply.version >= b
  IN /\ shown' = IF accept THEN [version |-> r.reply.version, visit |-> r.visit,
                 body |-> IF r.reply.keep = 0 THEN r.reply.tail ELSE SubSeq(shown.body,1,r.reply.keep) \o r.reply.tail] ELSE shown
     /\ dirty' = IF accept /\ Mode = "clear-on-reply" THEN FALSE ELSE dirty
     /\ UNCHANGED <<history, notice, visit, focused, online, frozen>>
Deliver == /\ req.active /\ req.reply # NoReply /\ online
           /\ Apply(req) /\ req' = NoReq /\ UNCHANGED late
Timeout == /\ req.active /\ (~late.active \/ req.reply = NoReply)
           /\ late' = IF req.reply # NoReply THEN req ELSE late
           /\ req' = NoReq /\ dirty' = focused
           /\ UNCHANGED <<history, notice, shown, visit, focused, online, frozen>>
\* A timed-out request no longer owns the active slot, even if its reply arrives.
DeliverLate == /\ late.active /\ online /\ late' = NoReq
               /\ UNCHANGED <<history, dirty, notice, req, shown, visit, focused, online, frozen>>
Next == (\E body \in {<<0, 0>>, <<1, 0>>, <<1, 1>>}, restart \in BOOLEAN: Publish(body, restart))
        \/ Freeze \/ Link \/ Navigate \/ Notify \/ Drop \/ Tick \/ Send \/ Read \/ Deliver \/ Timeout \/ DeliverLate
Spec == Init /\ [][Next]_vars
        /\ WF_vars(Notify) /\ WF_vars(Tick) /\ WF_vars(Send)
        /\ SF_vars(Read) /\ SF_vars(Deliver) /\ SF_vars(DeliverLate)
Exact == IF shown.version = 0 THEN TRUE ELSE shown.body = history[shown.version].body
OwnVisit == IF shown.version = 0 THEN TRUE ELSE focused /\ shown.visit = visit
CaughtUp == shown.version = Latest
Converges == (<>[](frozen /\ online /\ focused)) => <>[]CaughtUp
=============================================================================
