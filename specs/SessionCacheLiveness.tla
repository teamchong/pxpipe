---- MODULE SessionCacheLiveness ----
EXTENDS Naturals

\* Formal model of pxpipe's session cache-liveness state machine:
\*   - src/core/session-state.ts (noteHistoryRequest, noteCacheOutcome, markCacheDead)
\*   - src/core/proxy.ts (responseLeftNoCache -> markCacheDead, upstreamRes.ok && usage -> noteCacheOutcome)
\*
\* Models concurrent and sequential requests sharing a session key, including:
\*   - 200 responses with cache read/create usage
\*   - 200 responses with zero cache usage (provider confirms no live cache)
\*   - Transient 529/503/429 errors or aborted streams (no usage reported)
\*   - 413 / 400 prompt-too-long size rejections (markCacheDead)
\*   - Upstream cache eviction and wall-clock progression

CONSTANTS
  Reqs,       \* Set of request slots, e.g. {"r1", "r2"}
  MaxTime,    \* Bound on discrete ticks, e.g. 3
  Horizon     \* Horizon ticks (> Horizon => beyond COLD_HORIZON_MS)

VARIABLES
  now,
  lastSeenMs,               \* 0 = never seen, else > 0
  cacheDead,                \* BOOLEAN: explicit 413/400-size rejection flag
  lastCacheAlive,           \* "undef" | "true" | "false"
  everCacheAlive,           \* BOOLEAN
  reqState,                 \* [Reqs -> "idle" | "inflight"]
  upstreamCacheAlive,       \* Ghost: whether upstream still holds a live prefix cache
  repackedUnexpectedly,     \* Telemetry: cold=TRUE while upstream cache was live within horizon
  lastActionWasSizeReject,  \* Ghost: true if the last state-mutating response was a 413/400-too-long
  hadWriteAfterLastReject   \* Ghost: true if a cache read/write completed after the last size reject

vars == <<
  now, lastSeenMs, cacheDead, lastCacheAlive, everCacheAlive,
  reqState, upstreamCacheAlive, repackedUnexpectedly,
  lastActionWasSizeReject, hadWriteAfterLastReject
>>

TypeOK ==
  /\ now \in 1..MaxTime
  /\ lastSeenMs \in 0..MaxTime
  /\ cacheDead \in BOOLEAN
  /\ lastCacheAlive \in {"undef", "true", "false"}
  /\ everCacheAlive \in BOOLEAN
  /\ reqState \in [Reqs -> {"idle", "inflight"}]
  /\ upstreamCacheAlive \in BOOLEAN
  /\ repackedUnexpectedly \in BOOLEAN
  /\ lastActionWasSizeReject \in BOOLEAN
  /\ hadWriteAfterLastReject \in BOOLEAN

Init ==
  /\ now = 1
  /\ lastSeenMs = 0
  /\ cacheDead = FALSE
  /\ lastCacheAlive = "undef"
  /\ everCacheAlive = FALSE
  /\ reqState = [r \in Reqs |-> "idle"]
  /\ upstreamCacheAlive = FALSE
  /\ repackedUnexpectedly = FALSE
  /\ lastActionWasSizeReject = FALSE
  /\ hadWriteAfterLastReject = FALSE

\* Mirror of noteHistoryRequest() in src/core/session-state.ts
IsCold ==
  LET known == lastSeenMs > 0
      idleMs == now - lastSeenMs
      serverSaysAlive == lastCacheAlive = "true"
      serverSaysGone == lastCacheAlive = "false" /\ everCacheAlive
      beyondHorizon == known /\ idleMs > Horizon
  IN  cacheDead \/ (~serverSaysAlive /\ (serverSaysGone \/ beyondHorizon))

\* A request enters transform and calls noteHistoryRequest(sessionKey, now).
StartRequest(r) ==
  /\ reqState[r] = "idle"
  /\ LET cold == IsCold
     IN  /\ reqState' = [reqState EXCEPT ![r] = "inflight"]
         /\ lastSeenMs' = now
         /\ cacheDead' = FALSE
         /\ repackedUnexpectedly' =
              repackedUnexpectedly \/ (cold /\ upstreamCacheAlive /\ ~lastActionWasSizeReject)
         /\ upstreamCacheAlive' = IF cold THEN FALSE ELSE upstreamCacheAlive
         /\ lastActionWasSizeReject' = FALSE
         /\ hadWriteAfterLastReject' = FALSE
         /\ UNCHANGED <<now, lastCacheAlive, everCacheAlive>>

\* Upstream returns 200 OK with usage showing cache_read > 0 or cache_create > 0.
\* proxy.ts calls noteCacheOutcome(key, read, create) with alive = true,
\* which sets lastCacheAlive = true, everCacheAlive = true, cacheDead = false.
Complete200CacheAlive(r) ==
  /\ reqState[r] = "inflight"
  /\ reqState' = [reqState EXCEPT ![r] = "idle"]
  /\ lastCacheAlive' = "true"
  /\ everCacheAlive' = TRUE
  /\ cacheDead' = FALSE
  /\ upstreamCacheAlive' = TRUE
  /\ lastActionWasSizeReject' = FALSE
  /\ hadWriteAfterLastReject' = TRUE
  /\ UNCHANGED <<now, lastSeenMs, repackedUnexpectedly>>

\* Upstream returns 200 OK with usage showing both cache_read = 0 and cache_create = 0.
\* (e.g., cache genuinely evicted or request had no cache_control).
Complete200NoCache(r) ==
  /\ reqState[r] = "inflight"
  /\ reqState' = [reqState EXCEPT ![r] = "idle"]
  /\ lastCacheAlive' = "false"
  /\ upstreamCacheAlive' = FALSE
  /\ UNCHANGED <<now, lastSeenMs, cacheDead, everCacheAlive, repackedUnexpectedly,
                 lastActionWasSizeReject, hadWriteAfterLastReject>>

\* Upstream returns transient 529/503/429/500/401 or an aborted stream (usage undefined).
\* proxy.ts guards noteCacheOutcome on (upstreamRes.ok && usage), so session state is untouched.
CompleteTransientOrNoUsage(r) ==
  /\ reqState[r] = "inflight"
  /\ reqState' = [reqState EXCEPT ![r] = "idle"]
  /\ UNCHANGED <<now, lastSeenMs, cacheDead, lastCacheAlive, everCacheAlive,
                 upstreamCacheAlive, repackedUnexpectedly,
                 lastActionWasSizeReject, hadWriteAfterLastReject>>

\* Upstream rejects with 413 or 400 prompt-too-long (responseLeftNoCache = true).
\* proxy.ts calls markCacheDead(key), setting cacheDead = true.
CompleteSizeRejection(r) ==
  /\ reqState[r] = "inflight"
  /\ reqState' = [reqState EXCEPT ![r] = "idle"]
  /\ cacheDead' = TRUE
  /\ lastActionWasSizeReject' = TRUE
  /\ hadWriteAfterLastReject' = FALSE
  /\ UNCHANGED <<now, lastSeenMs, lastCacheAlive, everCacheAlive,
                 upstreamCacheAlive, repackedUnexpectedly>>

\* Wall clock advances within MaxTime.
Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<lastSeenMs, cacheDead, lastCacheAlive, everCacheAlive,
                 reqState, upstreamCacheAlive, repackedUnexpectedly,
                 lastActionWasSizeReject, hadWriteAfterLastReject>>

\* Upstream evicts the prefix cache (TTL expiry or memory pressure).
UpstreamEvict ==
  /\ upstreamCacheAlive = TRUE
  /\ upstreamCacheAlive' = FALSE
  /\ UNCHANGED <<now, lastSeenMs, cacheDead, lastCacheAlive, everCacheAlive,
                 reqState, repackedUnexpectedly,
                 lastActionWasSizeReject, hadWriteAfterLastReject>>

Next ==
  \/ \E r \in Reqs : StartRequest(r)
  \/ \E r \in Reqs : Complete200CacheAlive(r)
  \/ \E r \in Reqs : Complete200NoCache(r)
  \/ \E r \in Reqs : CompleteTransientOrNoUsage(r)
  \/ \E r \in Reqs : CompleteSizeRejection(r)
  \/ Tick
  \/ UpstreamEvict

Spec == Init /\ [][Next]_vars

\* INVARIANT 1: Never force a cold repack while a live upstream cache exists
\* (unless explicitly forced by an un-superseded 413/400-size rejection).
NoUnexpectedRepack == ~repackedUnexpectedly

\* INVARIANT 2: A successful cache read/write after a concurrent size rejection
\* must clear cacheDead so the next turn does not needlessly repack the fresh cache.
NoStaleCacheDead == ~(hadWriteAfterLastReject /\ cacheDead)

====
