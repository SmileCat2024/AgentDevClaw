------------------------ MODULE RuntimeBinding ------------------------
EXTENDS Naturals
CONSTANT Mode
None == <<0, 0, 0>>
\* [runtime incarnation, connection attempt, execution revision]
VARIABLES owner, link, rev, conn, latest, high, mirror, wire
vars == <<owner, link, rev, conn, latest, high, mirror, wire>>
Init == /\ owner = 1 /\ link = 1 /\ rev = 1
        /\ conn = 0 /\ latest = 0 /\ high = 0 /\ mirror = None /\ wire = {}

\* The host changes the session binding, not the publisher. Same-incarnation
\* reconnect changes only the connection; it does not invent an execution state.
Replace == /\ owner = 1 /\ owner' = 2 /\ link' = 1 /\ rev' = 1
           /\ conn' = 0 /\ latest' = 0 /\ high' = 0 /\ mirror' = None /\ UNCHANGED wire
Reconnect == /\ link = 1 /\ link' = 2 /\ UNCHANGED <<owner, rev, high, conn, latest, mirror, wire>>
Finish == /\ rev = 1 /\ rev' = 2 /\ UNCHANGED <<owner, link, high, conn, latest, mirror, wire>>

Capture(kind) == /\ (kind = "bind" \/ conn = link)
                 /\ wire' = wire \cup {[kind |-> kind, snap |-> <<owner, link, rev>>]}
                 /\ UNCHANGED <<owner, link, rev, high, conn, latest, mirror>>
Bind(f) == /\ f.kind = "bind"
           /\ f.snap[1] = owner \/ Mode = "register-elects-owner"
           /\ f.snap[2] > latest \/ (f.snap[2] = latest /\ conn = latest)
               \/ Mode = "older-link-rebinds"
           /\ conn' = f.snap[2] /\ latest' = IF conn' > latest THEN conn' ELSE latest
           /\ mirror' = IF f.snap[3] >= high THEN f.snap
                          ELSE IF conn' = conn THEN mirror ELSE None
           /\ high' = IF f.snap[3] > high THEN f.snap[3] ELSE high
           /\ UNCHANGED <<owner, link, rev, wire>>
Apply(f) == /\ f.kind = "state" /\ conn # 0
            /\ (f.snap[1] = owner /\ f.snap[2] = conn) \/ Mode = "old-link-publishes"
            /\ f.snap[3] >= high \/ Mode = "stale-repair"
            /\ mirror' = f.snap
            /\ high' = IF f.snap[3] > high THEN f.snap[3] ELSE high
            /\ UNCHANGED <<owner, link, rev, conn, latest, wire>>
Close(o, c) == /\ o = owner /\ c = conn /\ conn # 0 /\ conn' = 0 /\ mirror' = None
               /\ UNCHANGED <<owner, link, rev, high, latest, wire>>
Drop(f) == /\ wire' = wire \ {f} /\ UNCHANGED <<owner, link, rev, high, conn, latest, mirror>>
\* A successful refresh after link/read recovery, not a promise that an
\* unreachable publisher will eventually answer. This model checks safety.
Refresh == /\ conn = link /\ mirror' = <<owner, link, rev>> /\ high' = rev
           /\ UNCHANGED <<owner, link, rev, conn, latest, wire>>
Next == Replace \/ Reconnect \/ Finish \/ Refresh
        \/ (\E o \in 1..owner, c \in 1..2 : Close(o, c))
        \/ (\E k \in {"bind", "state"} : Capture(k))
        \/ (\E f \in wire : Bind(f) \/ Apply(f) \/ Drop(f))
        \/ UNCHANGED vars
Source == mirror = None \/ (mirror[1] = owner /\ mirror[2] = conn)
LinkOrder == conn = 0 \/ conn = latest
RevisionOrder == mirror = None \/ mirror[3] = high
Spec == Init /\ [][Next]_vars
==========================================================================
