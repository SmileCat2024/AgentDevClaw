------------------------ MODULE ConversationEntryIdentity ------------------------
EXTENDS Naturals

CONSTANTS Mode, Entry, Owner
VARIABLES visit, key, indexed, ready, presented, drafts, refs, sidebar
vars == <<visit, key, indexed, ready, presented, drafts, refs, sidebar>>

Keys == {"thread", "session"}
Init ==
  /\ visit = 0 /\ key = "none" /\ indexed = FALSE
  /\ ready = FALSE /\ presented = FALSE
  /\ drafts = {} /\ refs = {} /\ sidebar = "none"

(* Owner abstracts the authoritative identity of one Session. Readiness and
   presentation are independent of the completion of the browser catalog. *)
Explicit == Mode = "identity-with-target"
IndexKey == IF indexed THEN Owner ELSE "session"
OpenKey == IF Entry = "create" \/ Explicit THEN Owner ELSE IndexKey

Open ==
  /\ visit \in {0, 2}
  /\ Mode # "wait-for-catalog" \/ indexed
  /\ visit' = visit + 1
  /\ key' = OpenKey
  /\ UNCHANGED <<indexed, ready, presented, drafts, refs, sidebar>>

Catalog ==
  /\ ~indexed /\ indexed' = TRUE
  /\ UNCHANGED <<visit, key, ready, presented, drafts, refs, sidebar>>

RuntimeReady ==
  /\ visit > 0 /\ ~ready /\ ready' = TRUE
  /\ key' = IF visit = 1 /\ Entry = "create" /\ ~presented
                /\ ~(Explicit \/ Mode = "create-only") THEN IndexKey ELSE key
  /\ UNCHANGED <<visit, indexed, presented, drafts, refs, sidebar>>

Presentation ==
  /\ visit \in {1, 3} /\ key = "thread" /\ ~presented /\ presented' = TRUE
  /\ UNCHANGED <<visit, key, indexed, ready, drafts, refs, sidebar>>

Leave ==
  /\ visit = 1 /\ visit' = 2 /\ key' = "none"
  /\ UNCHANGED <<indexed, ready, presented, drafts, refs, sidebar>>

EditDraft ==
  /\ key \in Keys /\ drafts' = drafts \cup {key}
  /\ UNCHANGED <<visit, key, indexed, ready, presented, refs, sidebar>>

DropInComposer ==
  /\ key \in Keys /\ refs' = refs \cup {key}
  /\ UNCHANGED <<visit, key, indexed, ready, presented, drafts, sidebar>>

DropOnSidebar ==
  /\ key \in Keys /\ sidebar = "none"
  /\ sidebar' = IF Explicit THEN Owner ELSE IndexKey
  /\ UNCHANGED <<visit, key, indexed, ready, presented, drafts, refs>>

Next == Open \/ Catalog \/ RuntimeReady \/ Presentation \/ Leave
        \/ EditDraft \/ DropInComposer \/ DropOnSidebar
        \/ (visit = 3 /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Open)

CanonicalKey == key # "none" => key = Owner
SidebarCoherent == sidebar # "none" /\ key # "none" => sidebar = key
DraftReachable == drafts # {} /\ key # "none" => drafts = {key}
ReferenceReachable == refs # {} /\ key # "none" => refs = {key}
(* An open intent is already present at visit=0; catalog is not assumed fair. *)
OpensWithoutCatalog == <>(visit > 0)
=================================================================================
