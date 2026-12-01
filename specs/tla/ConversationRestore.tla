--------------------- MODULE ConversationRestore ---------------------
(***************************************************************************)
(* A page reload ends the page, not the conversation. The navigation owner  *)
(* keeps the open target across the reload, and the boot sequence re-opens *)
(* it as a new visit before any default landing. Only the authority's      *)
(* explicit ending, or the user's own navigation, makes the target go      *)
(* away. Mode selects the rule under test.                                 *)
(***************************************************************************)
EXTENDS Naturals

CONSTANT Mode

VARIABLES page, target, reply, reading, applied, navEpoch, readEpoch, visits, hadTarget, ended, userLeft, staleOpen
vars == <<page, target, reply, reading, applied, navEpoch, readEpoch, visits, hadTarget, ended, userLeft, staleOpen>>

Replies == {"open", "deleted", "unreadable"}

Init ==
  /\ \E t \in {"thread", "none"}:
       /\ target = t
       /\ hadTarget = (t = "thread")
  /\ page = "boot"
  /\ reply = "none"
  /\ reading = FALSE
  /\ applied = FALSE
  /\ navEpoch = 0
  \* Not read yet; the read records the navigation epoch it started in.
  /\ readEpoch = 0
  /\ visits = 0
  /\ ended = FALSE
  /\ userLeft = FALSE
  /\ staleOpen = FALSE

\* The boot sequence asks the authority about the remembered thread.
ReadAuthority ==
  /\ page = "boot" /\ target = "thread" /\ ~reading /\ reply = "none"
  /\ reading' = TRUE
  /\ readEpoch' = navEpoch
  /\ UNCHANGED <<page, target, reply, applied, navEpoch, visits, hadTarget, ended, userLeft, staleOpen>>

AuthorityAnswers(r) ==
  /\ reading /\ r \in Replies
  /\ reading' = FALSE
  /\ reply' = r
  /\ UNCHANGED <<page, target, applied, navEpoch, readEpoch, visits, hadTarget, ended, userLeft, staleOpen>>

\* The user's own navigation always wins over the boot sequence. Leaving is
\* enabled only while there is something to leave, which bounds the epochs.
UserLeaves ==
  /\ page # "landing" \/ target # "none" \/ ~userLeft
  /\ navEpoch' = navEpoch + 1
  /\ page' = "landing"
  /\ target' = "none"
  /\ userLeft' = TRUE
  /\ UNCHANGED <<reply, reading, applied, readEpoch, visits, hadTarget, ended, staleOpen>>

\* The restore continuation runs once the authority has answered, whatever the
\* page shows by then. A navigation made during the read is the user's and wins.
ApplyRestore ==
  /\ ~applied /\ reply # "none" /\ ~reading
  /\ applied' = TRUE
  /\ LET during == readEpoch # navEpoch
         deleted == reply = "deleted"
         forgets == deleted \/ (reply = "unreadable" /\ Mode = "unreadable-forgets")
         opens == ~forgets /\ (~during \/ Mode = "stale-restore")
     IN /\ staleOpen' = (staleOpen \/ (during /\ opens))
        /\ visits' = IF opens THEN visits + 1 ELSE visits
        /\ IF opens
           THEN /\ page' = "conversation"
                /\ UNCHANGED <<target, ended>>
           ELSE IF forgets
                   THEN /\ target' = "none"
                        /\ page' = "landing"
                        /\ ended' = (ended \/ deleted)
                   ELSE UNCHANGED <<target, page, ended>>
  /\ UNCHANGED <<reply, reading, navEpoch, readEpoch, hadTarget, userLeft>>

RestoreApplies == ApplyRestore /\ Mode # "restore-never-applies"

\* The default landing runs after the restore continuation and yields to a
\* navigation the user made meanwhile. "landing-first" lets it run ahead of
\* the restore, as the boot sequence did before the reload was covered.
DefaultLands ==
  /\ page = "boot"
  /\ target = "none" \/ applied \/ Mode = "landing-first"
  /\ navEpoch = 0
  /\ page' = "landing"
  /\ UNCHANGED <<target, reply, reading, applied, navEpoch, readEpoch, visits, hadTarget, ended, userLeft, staleOpen>>

Next == ReadAuthority \/ (\E r \in Replies: AuthorityAnswers(r)) \/ UserLeaves \/ RestoreApplies \/ DefaultLands
        \/ UNCHANGED vars

(* The read always completes: the authority's answer, an explicit ending, or a
   timeout. The user's navigation is deliberately not made fair. *)
Spec == Init /\ [][Next]_vars
        /\ WF_vars(ReadAuthority) /\ WF_vars(\E r \in Replies: AuthorityAnswers(r))
        /\ WF_vars(RestoreApplies) /\ WF_vars(DefaultLands)

LandingNeedsNoTarget == page = "landing" => target = "none"
ForgetOnlyByAuthorityOrUser == target = "thread" \/ ~hadTarget \/ ended \/ userLeft
NoStaleOpen == ~staleOpen
RestoreCompletes == [](page = "boot" => <>(page # "boot"))
=============================================================================
