------------------------ MODULE ChatHostContinuity ------------------------
EXTENDS Naturals

CONSTANTS Mode, MaxAttempts, MaxVisit
VARIABLES route, view, authority, signal, request, online, directory, manual

vars == <<route, view, authority, signal, request, online, directory, manual>>
Kinds == {"home", "thread", "session", "history"}
Phases == {"idle", "rotating", "done", "failed"}
Heads == 1..(MaxAttempts + 1)
Visits == 1..MaxVisit
NoFact == [rev |-> 0, head |-> 1, phase |-> "idle", op |-> 0]
EmptySignal == [visit |-> 0, fact |-> NoFact]
EmptyRequest == [visit |-> 0, head |-> 0]
ManualStages == {"none", "sent", "awaiting-reply", "acknowledged"}
NoManual == [stage |-> "none", head |-> 0, admitted |-> FALSE]

Editable(kind) == kind \in {"thread", "session"}
Editor(kind, visit) == IF Editable(kind) THEN visit ELSE 0
Target(kind, pin, visit) == [kind |-> kind, pin |-> pin, visit |-> visit]
FreshView(target) ==
  [surface |-> target.kind, editor |-> Editor(target.kind, target.visit),
   shown |-> target.pin, body |-> target.pin, known |-> NoFact,
   high |-> 0, appliedVisit |-> 0, appliedKnownHead |-> target.pin]

Init ==
  /\ route = Target("thread", 1, 1)
  /\ view = FreshView(route)
  /\ authority = [fact |-> NoFact, attempts |-> 0]
  /\ signal = EmptySignal /\ request = EmptyRequest
  /\ online = TRUE /\ directory = TRUE /\ manual = NoManual

(* Changes to the selected target are independent of every service action. *)
Navigate(kind, pin) ==
  /\ route.visit < MaxVisit
  /\ kind # route.kind
  /\ route' = Target(kind, pin, route.visit + 1)
  /\ view' = FreshView(route') /\ manual' = NoManual
  /\ UNCHANGED <<authority, signal, request, online, directory>>

(* A 404 is an execution observation; a missing catalog entry may last forever. *)
Runtime404 ==
  /\ directory
  /\ directory' = FALSE
  /\ view' = IF Mode = "runtime-navigation" /\ Editable(route.kind)
            THEN [view EXCEPT !.surface = "home", !.editor = 0]
            ELSE view
  /\ UNCHANGED <<route, authority, signal, request, online, manual>>
CatalogUp ==
  /\ ~directory /\ directory' = TRUE
  /\ UNCHANGED <<route, view, authority, signal, request, online, manual>>
NetworkChange ==
  /\ online' = ~online
  /\ UNCHANGED <<route, view, authority, signal, request, directory, manual>>

(* One manual intent per visit in this abstraction; visit is its operation id.
   This is not a model of inbox commands, HTTP retries, or persistent jobs. *)
Click ==
  /\ route.kind = "thread" /\ manual.stage = "none"
  /\ manual' = [stage |-> "sent", head |-> view.known.head, admitted |-> FALSE]
  /\ UNCHANGED <<route, view, authority, signal, request, online, directory>>

Begin(op) ==
  /\ authority.attempts < MaxAttempts
  /\ authority.fact.phase # "rotating"
  /\ authority' = [fact |-> [authority.fact EXCEPT !.rev = @ + 1,
                              !.phase = "rotating", !.op = op],
                    attempts |-> authority.attempts + 1]

CanAdmit == manual.head = authority.fact.head /\ authority.fact.phase # "rotating"
            /\ authority.attempts < MaxAttempts

ManualAdmission ==
  /\ online /\ manual.stage = "sent"
  /\ IF CanAdmit THEN Begin(route.visit) ELSE UNCHANGED authority
  /\ manual' = [manual EXCEPT !.stage = "awaiting-reply", !.admitted = CanAdmit]
  /\ UNCHANGED <<route, view, signal, request, online, directory>>

(* A reply may be delayed or never delivered. Its outcome handling and operation
   status recovery are outside the model; it only ends the local pending stage. *)
ManualReply ==
  /\ online /\ manual.stage = "awaiting-reply"
  /\ (~manual.admitted \/ view.known.op = route.visit)
  /\ manual' = [manual EXCEPT !.stage = "acknowledged"]
  /\ UNCHANGED <<route, view, authority, signal, request, online, directory>>

AutoBegin == Begin(0) /\ UNCHANGED <<route, view, signal, request, online, directory, manual>>

Finish(success) ==
  /\ authority.fact.phase = "rotating"
  /\ authority' = [authority EXCEPT !.fact.rev = @ + 1,
                    !.fact.head = IF success THEN @ + 1 ELSE @,
                    !.fact.phase = IF success THEN "done" ELSE "failed"]
  /\ UNCHANGED <<route, view, signal, request, online, directory, manual>>

(* Capturing a notification is optional; losing it disconnects no view. The
   independent read abstracts successful request+response to the authority. *)
CaptureSignal ==
  /\ route.kind = "thread" /\ signal = EmptySignal
  /\ signal' = [visit |-> route.visit, fact |-> authority.fact]
  /\ UNCHANGED <<route, view, authority, request, online, directory, manual>>

DropSignal ==
  /\ signal # EmptySignal /\ signal' = EmptySignal
  /\ UNCHANGED <<route, view, authority, request, online, directory, manual>>

AcceptFact(fact) ==
  IF fact.rev > view.known.rev \/ Mode = "unfenced-facts"
  THEN IF Mode = "publish-identity-first" /\ fact.head # view.shown
       THEN [view EXCEPT !.known = fact, !.high = IF fact.rev > @ THEN fact.rev ELSE @,
                         !.shown = fact.head, !.body = 0]
       ELSE [view EXCEPT !.known = fact, !.high = IF fact.rev > @ THEN fact.rev ELSE @]
  ELSE view

ReceiveSignal ==
  /\ online /\ signal # EmptySignal
  /\ view' = IF route.kind = "thread" /\ signal.visit = route.visit
            THEN AcceptFact(signal.fact) ELSE view
  /\ signal' = EmptySignal
  /\ UNCHANGED <<route, authority, request, online, directory, manual>>

Refresh ==
  /\ Mode # "no-reconcile" /\ online /\ route.kind = "thread"
  /\ authority.fact.rev > view.known.rev
  /\ view' = AcceptFact(authority.fact)
  /\ UNCHANGED <<route, authority, signal, request, online, directory, manual>>

FetchBaseline ==
  /\ online /\ route.kind = "thread" /\ request = EmptyRequest
  /\ view.known.head # view.shown
  /\ (Mode # "runtime-directory-gate" \/ directory)
  /\ request' = [visit |-> route.visit, head |-> view.known.head]
  /\ UNCHANGED <<route, view, authority, signal, online, directory, manual>>

ApplyBaseline ==
  /\ online /\ request # EmptyRequest
  /\ view' = IF route.kind = "thread"
              /\ (request.head = view.known.head \/ Mode = "unfenced-head")
              /\ (request.visit = route.visit \/ Mode = "unfenced-visit")
            THEN [view EXCEPT !.shown = request.head, !.body = request.head,
                   !.editor = IF Mode = "editor-rebind" THEN MaxVisit + 1 ELSE @,
                   !.appliedVisit = request.visit, !.appliedKnownHead = view.known.head]
            ELSE view
  /\ request' = EmptyRequest
  /\ UNCHANGED <<route, authority, signal, online, directory, manual>>

Next ==
  \/ \E kind \in Kinds: Navigate(kind, IF kind = "home" THEN 0 ELSE 1)
  \/ Runtime404 \/ CatalogUp \/ NetworkChange
  \/ Click \/ ManualAdmission \/ ManualReply \/ AutoBegin \/ \E success \in BOOLEAN: Finish(success)
  \/ CaptureSignal \/ DropSignal \/ ReceiveSignal \/ Refresh
  \/ FetchBaseline \/ ApplyBaseline

(* Network and the runtime catalog are deliberately not made fair. Progress is
   conditional on the link staying up; the catalog may stop changing offline. *)
Spec == Init /\ [][Next]_vars
        /\ WF_vars(Refresh) /\ WF_vars(FetchBaseline) /\ WF_vars(ApplyBaseline)

FactType == [rev : 0..(2 * MaxAttempts), head : Heads, phase : Phases, op : 0..MaxVisit]
TypeOK ==
  /\ route \in [kind : Kinds, pin : 0..1, visit : Visits]
  /\ view \in [surface : Kinds, editor : 0..(MaxVisit + 1), shown : Heads \cup {0},
               body : Heads \cup {0}, known : FactType, high : 0..(2 * MaxAttempts),
               appliedVisit : 0..MaxVisit, appliedKnownHead : Heads \cup {0}]
  /\ authority \in [fact : FactType, attempts : 0..MaxAttempts]
  /\ signal \in [visit : 0..MaxVisit, fact : FactType]
  /\ request \in [visit : 0..MaxVisit, head : Heads \cup {0}]
  /\ online \in BOOLEAN /\ directory \in BOOLEAN
  /\ manual \in [stage : ManualStages, head : Heads \cup {0}, admitted : BOOLEAN]

SurfaceMatchesRoute == view.surface = route.kind
EditorMatchesVisit == view.editor = Editor(route.kind, route.visit)
CoherentBaseline == /\ view.shown = view.body
                    /\ (route.kind # "home" => view.body \in Heads)
PresentationNotAhead == route.kind = "thread" => view.shown <= view.known.head
PinnedHistory == route.kind \in {"history", "session"} => view.shown = route.pin
ApplyIsVisitScoped == view.appliedVisit \in {0, route.visit}
ApplyMatchesKnownHead == view.appliedVisit # 0 => view.shown = view.appliedKnownHead
NoRegression == view.known.rev = view.high

ManualUnconfirmed == manual.stage \in {"sent", "awaiting-reply"}
                     /\ view.known.op # route.visit
VisiblePhase ==
  IF Mode = "optimistic-accepted" /\ ManualUnconfirmed THEN "accepted"
  ELSE IF ManualUnconfirmed /\ Mode # "no-local-feedback"
       /\ ~(Mode = "drop-before-confirmation" /\ manual.stage = "awaiting-reply")
       THEN "submitting"
  ELSE IF view.known.phase = "rotating" THEN "accepted"
  ELSE "idle"
ManualFeedback == ManualUnconfirmed => VisiblePhase = "submitting"
NoFalseAcceptance == VisiblePhase = "accepted" => view.known.phase = "rotating"

Converges ==
  (<>[](route.kind = "thread" /\ online /\ authority.fact.phase # "rotating"))
  => <>[](route.kind = "thread" /\ view.known = authority.fact /\ view.shown = authority.fact.head)
=============================================================================
