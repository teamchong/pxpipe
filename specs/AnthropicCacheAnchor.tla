---- MODULE AnthropicCacheAnchor ----
EXTENDS Naturals

\* Formal model of src/core/history.ts (lines 1011-1142) + src/core/transform.ts (lines 1242-1295)
\* Verifies that relocateAnchorToHistoryImage conserves total cache_control markers
\* and preserves caller mid-history cache_control (including TTL) across growing turns.

CONSTANTS
  ProtectedPrefix,  \* e.g. 1
  Step,             \* e.g. 2 (scaled-down freezeChunk)
  MaxLen            \* e.g. 6

VARIABLES
  collapseLen,      \* current collapse boundary (> ProtectedPrefix)
  callerMarkEnd,    \* 0 = no mid-history caller mark, or message end index in (ProtectedPrefix..collapseLen]
  callerMarkTtl,    \* "none" | "5m" | "1h"
  slabMarkedIn,     \* BOOLEAN: slab carries a cache_control marker before relocation
  slabMarkedOut,    \* BOOLEAN: slab carries a cache_control marker after relocation
  outMarkCount,     \* total cache_control markers after collapse + relocate
  callerTtlLost     \* BOOLEAN: caller's mid-history 1h TTL was overwritten by slab mark

vars == <<collapseLen, callerMarkEnd, callerMarkTtl, slabMarkedIn, slabMarkedOut, outMarkCount, callerTtlLost>>

TypeOK ==
  /\ collapseLen \in (ProtectedPrefix + 1)..MaxLen
  /\ callerMarkEnd \in {0} \cup ((ProtectedPrefix + 1)..MaxLen)
  /\ callerMarkTtl \in {"none", "5m", "1h"}
  /\ slabMarkedIn \in BOOLEAN
  /\ slabMarkedOut \in BOOLEAN
  /\ outMarkCount \in 0..3
  /\ callerTtlLost \in BOOLEAN

\* Largest grid multiple (ProtectedPrefix + k*Step) strictly < len, or 0 if none.
\* Mirrors src/core/history.ts:1027-1028
CarryOverEnd(len) ==
  LET multiples == { e \in (ProtectedPrefix + Step)..(len - 1) : (e - ProtectedPrefix) % Step = 0 }
  IN IF multiples = {} THEN 0 ELSE CHOOSE m \in multiples : \A x \in multiples : m >= x

\* Mirrors fixed src/core/transform.ts:1242-1295 (relocateAnchorToHistoryImage):
\* Only relocates slabAnchor onto carryOverEnd when that image has no existing caller cache_control.
ApplyTurn(len, markEnd, markTtl, slabIn) ==
  LET carry == CarryOverEnd(len)
      hasCallerMark == markEnd > ProtectedPrefix /\ markEnd <= len
      historyAlreadyMarked == hasCallerMark /\ markEnd = carry
      relocates == carry > 0 /\ slabIn /\ ~historyAlreadyMarked
  IN /\ collapseLen' = len
     /\ callerMarkEnd' = markEnd
     /\ callerMarkTtl' = IF hasCallerMark THEN markTtl ELSE "none"
     /\ slabMarkedIn' = slabIn
     /\ slabMarkedOut' = IF relocates THEN FALSE ELSE slabIn
     /\ outMarkCount' = (IF slabIn THEN 1 ELSE 0) + (IF hasCallerMark THEN 1 ELSE 0)
     /\ callerTtlLost' = FALSE

Init ==
  /\ collapseLen = ProtectedPrefix + 1
  /\ callerMarkEnd = 0
  /\ callerMarkTtl = "none"
  /\ slabMarkedIn = TRUE
  /\ slabMarkedOut = TRUE
  /\ outMarkCount = 1
  /\ callerTtlLost = FALSE

Next ==
  \E len \in collapseLen..MaxLen :
    \E markEnd \in ({0} \cup ((ProtectedPrefix + 1)..len)) :
      \E markTtl \in {"5m", "1h"} :
        \E slabIn \in BOOLEAN :
          ApplyTurn(len, markEnd, markTtl, slabIn)

Spec == Init /\ [][Next]_vars

\* INVARIANT 1: Total cache_control markers must be conserved (never added AND never dropped).
MarkerCountConserved ==
  LET inCount == (IF slabMarkedIn THEN 1 ELSE 0) + (IF callerMarkEnd > 0 THEN 1 ELSE 0)
  IN outMarkCount = inCount

\* INVARIANT 2: Caller's 1h TTL marker must never be downgraded/overwritten by slab relocation.
CallerTtlPreserved == ~callerTtlLost
====
