--------------------- MODULE ThreadHeadPresentation ---------------------
EXTENDS Naturals, FiniteSets
CONSTANT Mode
VARIABLES visit, head, shown, requests, catalog, fault
vars == <<visit, head, shown, requests, catalog, fault>>
Init == /\ visit = 1 /\ head = 1 /\ shown = 1
        /\ requests = {} /\ catalog = FALSE /\ fault = "none"

\* Fact responses are deliberately not serialized; a response for generation 2
\* may finish after one for generation 3. A visit starts with a readable baseline.
Observe(n) == /\ n \in 1..3 /\ n # head
              /\ n > head \/ Mode = "accept-old-fact"
              /\ head' = n
              /\ fault' = IF n < head THEN "fact" ELSE fault
              /\ UNCHANGED <<visit, shown, requests, catalog>>
Reopen == /\ visit = 1 /\ visit' = 2
          /\ head' = 1 /\ shown' = 1
          /\ UNCHANGED <<requests, catalog, fault>>
Start == LET r == [owner |-> visit, gen |-> head] IN
         /\ shown # head /\ r \notin requests /\ Cardinality(requests) < 2
         /\ requests' = requests \cup {r}
         /\ UNCHANGED <<visit, head, shown, catalog, fault>>
Complete(r, payload) ==
  LET eligible == (r.owner = visit \/ Mode = "accept-old-visit")
                 /\ (r.gen = head \/ Mode = "accept-obsolete-body")
                 /\ (payload # "missing" \/ Mode = "missing-is-empty")
                 /\ (catalog \/ Mode # "wait-for-catalog")
  IN /\ requests' = requests \ {r}
     /\ shown' = IF eligible THEN r.gen ELSE shown
     /\ fault' = CASE ~eligible -> fault
                      [] r.owner # visit -> "visit"
                      [] r.gen # head -> "body"
                      [] payload = "missing" -> "missing"
                      [] OTHER -> fault
  /\ UNCHANGED <<visit, head, catalog>>
CatalogArrives == /\ ~catalog /\ catalog' = TRUE
                  /\ UNCHANGED <<visit, head, shown, requests, fault>>

\* Viewer attachment observes the already-published Session. A failed initial
\* live read is not an authoritative empty replacement for that baseline.
LiveReadFails == /\ shown > 1 /\ catalog
                 /\ shown' = IF Mode = "live-error-clears" THEN 0 ELSE shown
                 /\ UNCHANGED <<visit, head, requests, catalog, fault>>
\* Separate successful response action: recovery assumes that a pending
\* authoritative read can succeed, not that an unavailable disk becomes readable.
ReadSuccess == \E r \in requests : \E p \in {"empty", "nonempty"}: Complete(r,p)
Next == (\E n \in 1..3: Observe(n)) \/ Reopen \/ Start \/ ReadSuccess \/ CatalogArrives
        \/ (\E r \in requests: Complete(r,"missing")) \/ LiveReadFails \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
NoStaleFact == fault # "fact"
NoStaleVisit == fault # "visit"
NoObsoleteBody == fault # "body"
MissingDoesNotPublish == fault # "missing"
LiveFailureKeepsBaseline == shown > 0
\* Existence of a commit transition for an available response is checked even
\* while the runtime catalog remains absent. This is not eventual success on IO.
PublicationEnabled ==
  \A r \in requests: (r.owner = visit /\ r.gen = head /\ shown # head)
    => ENABLED (Complete(r,"empty") /\ shown' = head)
=============================================================================
