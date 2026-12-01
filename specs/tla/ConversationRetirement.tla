--------------------- MODULE ConversationRetirement ---------------------
EXTENDS Naturals

CONSTANT Mode
VARIABLES nav, binding, observation, catalog, body, editor, violation
vars == <<nav, binding, observation, catalog, body, editor, violation>>
Targets == {"thread", "session", "home", "history"}
Editable(t) == t \in {"thread", "session"}
Key(t) == CASE t = "thread" -> "thread:X" [] t = "session" -> "session:A" [] OTHER -> "none"
NoObservation == [visit |-> 0, runtime |-> "none", binding |-> 0]
Init ==
  /\ nav = [target |-> "thread", visit |-> 1]
  /\ binding = [id |-> "A", epoch |-> 1]
  /\ observation = NoObservation
  /\ catalog = "visible"
  /\ body = "thread"
  /\ editor = Key("thread")
  /\ violation = FALSE

Navigate(t) ==
  /\ nav.visit < 3 /\ t # nav.target
  /\ nav' = [target |-> t, visit |-> nav.visit + 1]
  /\ binding' = [id |-> IF Editable(t) THEN "A" ELSE "none", epoch |-> binding.epoch + 1]
  /\ body' = t /\ editor' = Key(t)
  /\ UNCHANGED <<observation, catalog, violation>>

Observe404 ==
  /\ binding.id # "none" /\ observation = NoObservation
  /\ observation' = [visit |-> nav.visit, runtime |-> binding.id, binding |-> binding.epoch]
  /\ UNCHANGED <<nav, binding, catalog, body, editor, violation>>

Apply404 ==
  /\ observation # NoObservation
  /\ observation' = NoObservation
  /\ LET current == observation.visit = nav.visit /\ observation.binding = binding.epoch
         apply == observation.runtime = binding.id /\ (current \/ Mode = "runtime-id-only")
     IN /\ binding' = IF apply THEN [binding EXCEPT !.id = "none"] ELSE binding
        /\ body' = IF apply /\ Mode = "clear-body" THEN "home" ELSE body
        /\ editor' = IF apply /\ Mode = "runtime-draft-key" THEN "none" ELSE editor
        /\ violation' = IF apply /\ ~current THEN TRUE ELSE violation
  /\ UNCHANGED <<nav, catalog>>

\* A different successor can bind without navigation, as can a replacement
\* instance with the same Viewer address. Both invalidate outstanding reads.
BindSuccessor == /\ nav.target = "thread" /\ binding.epoch < 4
                 /\ \E id \in {"A", "B"}: binding' = [id |-> id, epoch |-> binding.epoch + 1]
                 /\ UNCHANGED <<nav, observation, catalog, body, editor, violation>>

CatalogOmission ==
  /\ catalog = "visible" /\ catalog' = "missing"
  /\ body' = IF Mode = "catalog-owns-page" /\ Editable(nav.target) THEN "home" ELSE body
  /\ UNCHANGED <<nav, binding, observation, editor, violation>>

Next == (\E t \in Targets: Navigate(t)) \/ Observe404 \/ Apply404 \/ BindSuccessor \/ CatalogOmission
        \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

PageMatchesNavigation == body = nav.target
StableEditorKey == editor = Key(nav.target)
OnlyCurrentBindingRetires == ~violation
=============================================================================
