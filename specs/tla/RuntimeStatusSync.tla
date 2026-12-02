----------------------- MODULE RuntimeStatusSync -----------------------
EXTENDS Naturals, FiniteSets

CONSTANT Mode, Recovery
Empty == [owner |-> 0, rev |-> 0, phase |-> "unknown"]

VARIABLES live, mirror, view, online, paused, wire, shown, shownView, high
vars == <<live, mirror, view, online, paused, wire, shown, shownView, high>>

Init ==
  /\ live = [owner |-> 1, rev |-> 1, phase |-> "working"]
  /\ view = 1 /\ online = TRUE /\ paused = FALSE /\ wire = {}
  /\ mirror = live /\ shown = Empty /\ shownView = 0 /\ high = 0

Advance ==
  /\ ~paused /\ live.rev < 2
  /\ live' = [live EXCEPT !.rev = @ + 1, !.phase = "done"]
  /\ UNCHANGED <<mirror, view, online, paused, wire, shown, shownView, high>>

\* The authoritative generation is a binding fact, not chosen by whichever reply arrives.
Replace ==
  /\ ~paused /\ live.owner = 1
  /\ live' = [owner |-> 2, rev |-> 1, phase |-> "working"]
  /\ mirror' = Empty /\ shown' = Empty /\ shownView' = 0 /\ high' = 0
  /\ UNCHANGED <<view, online, paused, wire>>

\* A replacement, view change or disconnect is a freshness barrier. A return visit
\* to the same runtime is still a new visit; an old HTTP response may remain in flight.
VisitOrDisconnect ==
  /\ ~paused /\ online /\ view < 2
  /\ view' = view + 1 /\ online' \in BOOLEAN
  /\ shown' = Empty /\ shownView' = 0
  /\ UNCHANGED <<live, mirror, paused, wire, high>>

Reconnect ==
  /\ ~paused /\ ~online /\ online' = TRUE
  /\ UNCHANGED <<live, mirror, view, paused, wire, shown, shownView, high>>

Freeze ==
  /\ online /\ paused' = TRUE
  /\ UNCHANGED <<live, mirror, view, online, wire, shown, shownView, high>>

\* A live publication can be missed (Advance need not update the mirror).
\* Repairing only the browser-to-Viewer hop does not recover a missed publication.
SyncMirror ==
  /\ mirror # live
  /\ ~paused \/ (Recovery /\ Mode # "browser-only-repair")
  /\ mirror' = live
  /\ UNCHANGED <<live, view, online, paused, wire, shown, shownView, high>>

\* Capture and delivery are separate. Retaining a frame models duplicate delivery.
Capture(channel) ==
  /\ ~paused /\ online /\ mirror # Empty /\ Cardinality(wire) < 2
  /\ wire' = wire \cup {[visit |-> view, channel |-> channel, snap |-> mirror]}
  /\ UNCHANGED <<live, mirror, view, online, paused, shown, shownView, high>>

Drop(f) ==
  /\ wire' = wire \ {f}
  /\ UNCHANGED <<live, mirror, view, online, paused, shown, shownView, high>>

Accept(f) ==
  /\ online
  /\ (Mode = "unfenced-owner" \/ f.snap.owner = live.owner)
  /\ (Mode = "unfenced-visit" \/ f.visit = view)
  /\ (Mode = "last-arrival-wins" \/ f.snap.rev > high
      \/ (shown = Empty /\ f.snap.rev = high))

Deliver(f) ==
  /\ Accept(f)
  /\ shown' = f.snap /\ shownView' = f.visit /\ high' = IF f.snap.rev > high THEN f.snap.rev ELSE high
  /\ UNCHANGED <<live, mirror, view, online, paused, wire>>

\* A successful read of the mirror, independent of push traffic. It uses the
\* same admission rule as a streamed snapshot. Freeze stops external changes,
\* not repair; fairness describes what happens once the system can recover.
Repair ==
  /\ Recovery /\ paused /\ mirror # Empty
  /\ Deliver([visit |-> view, channel |-> "query", snap |-> mirror])

Next ==
  \/ Advance \/ Replace \/ VisitOrDisconnect \/ Reconnect \/ Freeze \/ SyncMirror \/ Repair
  \/ \E channel \in {"push", "query"}: Capture(channel)
  \/ \E f \in wire: Drop(f) \/ Deliver(f)
  \/ UNCHANGED vars

OwnRuntime == shown = Empty \/ shown.owner = live.owner
OwnVisit == shown = Empty \/ shownView = view
NoVersionRegression == shown = Empty \/ shown.rev = high
NoOfflineClaim == online \/ shown = Empty
Converges == (paused /\ online) ~> (shown = live)
StaysCurrent == (paused /\ online /\ shown = live) ~> [] (shown = live)
Spec == Init /\ [][Next]_vars /\ WF_vars(SyncMirror) /\ WF_vars(Repair)
=========================================================================
