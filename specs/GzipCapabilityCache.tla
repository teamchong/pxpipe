---- MODULE GzipCapabilityCache ----
EXTENDS Naturals

\* Formal model of pxpipe's outbound gzip negotiation & capability cache
\* in src/core/proxy.ts (gzipSupport, rememberGzipSupport, 415/400/422 retry).
\*
\* Verifies that a host which genuinely supports Content-Encoding: gzip is never
\* permanently poisoned as "unsupported" when an uncompressed retry encounters
\* a transient 429/5xx response or repeats a genuine 400/422 payload error.

CONSTANTS
  Reqs    \* Set of request slots, e.g. {"r1", "r2"}

VARIABLES
  hostSupportsGzip,   \* Ground truth BOOLEAN: does the upstream accept gzip?
  gzipCache,          \* "unknown" | "supported" | "unsupported"
  reqPhase,           \* [Reqs -> "idle" | "sent_gzip" | "retry_plain" | "done"]
  reqKind,            \* [Reqs -> "valid" | "bad400"]
  reqKnownAtStart,    \* [Reqs -> "unknown" | "supported" | "unsupported"]
  reqRejectedStatus   \* [Reqs -> {0, 400, 415, 422}]

vars == <<
  hostSupportsGzip, gzipCache, reqPhase, reqKind, reqKnownAtStart, reqRejectedStatus
>>

TypeOK ==
  /\ hostSupportsGzip \in BOOLEAN
  /\ gzipCache \in {"unknown", "supported", "unsupported"}
  /\ reqPhase \in [Reqs -> {"idle", "sent_gzip", "retry_plain", "done"}]
  /\ reqKind \in [Reqs -> {"valid", "bad400"}]
  /\ reqKnownAtStart \in [Reqs -> {"unknown", "supported", "unsupported"}]
  /\ reqRejectedStatus \in [Reqs -> {0, 400, 415, 422}]

Init ==
  /\ hostSupportsGzip \in BOOLEAN
  /\ gzipCache = "unknown"
  /\ reqPhase = [r \in Reqs |-> "idle"]
  /\ reqKind = [r \in Reqs |-> "valid"]
  /\ reqKnownAtStart = [r \in Reqs |-> "unknown"]
  /\ reqRejectedStatus = [r \in Reqs |-> 0]

\* Start an outbound request with a large JSON body.
\* If gzipCache = "unsupported", send uncompressed directly (no probe).
\* Otherwise compress and send with Content-Encoding: gzip.
StartRequest(r, kind) ==
  /\ reqPhase[r] = "idle"
  /\ kind \in {"valid", "bad400"}
  /\ reqKind' = [reqKind EXCEPT ![r] = kind]
  /\ reqKnownAtStart' = [reqKnownAtStart EXCEPT ![r] = gzipCache]
  /\ reqPhase' = [reqPhase EXCEPT ![r] = IF gzipCache = "unsupported" THEN "done" ELSE "sent_gzip"]
  /\ UNCHANGED <<hostSupportsGzip, gzipCache, reqRejectedStatus>>

\* Gzipped attempt succeeds with 2xx -> rememberGzipSupport(key, "supported").
GzipReply200(r) ==
  /\ reqPhase[r] = "sent_gzip"
  /\ hostSupportsGzip = TRUE
  /\ reqKind[r] = "valid"
  /\ gzipCache' = "supported"
  /\ reqPhase' = [reqPhase EXCEPT ![r] = "done"]
  /\ UNCHANGED <<hostSupportsGzip, reqKind, reqKnownAtStart, reqRejectedStatus>>

\* Gzipped attempt rejected with 415 (host rejects Content-Encoding) -> retry uncompressed.
GzipReply415(r) ==
  /\ reqPhase[r] = "sent_gzip"
  /\ hostSupportsGzip = FALSE
  /\ reqRejectedStatus' = [reqRejectedStatus EXCEPT ![r] = 415]
  /\ reqPhase' = [reqPhase EXCEPT ![r] = "retry_plain"]
  /\ UNCHANGED <<hostSupportsGzip, gzipCache, reqKind, reqKnownAtStart>>

\* Gzipped attempt returns 400 (either gateway choked on raw gzip bytes or genuine bad request).
\* Retry uncompressed only if knownGzip at start was not "supported".
GzipReply400(r) ==
  /\ reqPhase[r] = "sent_gzip"
  /\ (hostSupportsGzip = FALSE \/ reqKind[r] = "bad400")
  /\ IF reqKnownAtStart[r] # "supported"
       THEN /\ reqRejectedStatus' = [reqRejectedStatus EXCEPT ![r] = 400]
            /\ reqPhase' = [reqPhase EXCEPT ![r] = "retry_plain"]
       ELSE /\ reqPhase' = [reqPhase EXCEPT ![r] = "done"]
            /\ UNCHANGED reqRejectedStatus
  /\ UNCHANGED <<hostSupportsGzip, gzipCache, reqKind, reqKnownAtStart>>

\* Uncompressed retry receives the deterministic response (200 for valid, 400 for bad400).
\* Mark unsupported only if retry succeeded (2xx) or cleared a 415 with a non-transient non-415.
RetryReplyExpected(r) ==
  /\ reqPhase[r] = "retry_plain"
  /\ LET retryStatus == IF reqKind[r] = "valid" THEN 200 ELSE 400
         retrySucceeded == retryStatus >= 200 /\ retryStatus < 300
         retryCleared415 == reqRejectedStatus[r] = 415 /\ retryStatus # 415 /\ retryStatus # 429 /\ retryStatus < 500
     IN  /\ gzipCache' = IF retrySucceeded \/ retryCleared415 THEN "unsupported" ELSE gzipCache
         /\ reqPhase' = [reqPhase EXCEPT ![r] = "done"]
         /\ UNCHANGED <<hostSupportsGzip, reqKind, reqKnownAtStart, reqRejectedStatus>>

\* Uncompressed retry hits a transient 429 or 5xx (503/529) regardless of payload validity.
\* Must NOT mark the host unsupported.
RetryReplyTransient(r) ==
  /\ reqPhase[r] = "retry_plain"
  /\ LET retryStatus == 503
         retrySucceeded == retryStatus >= 200 /\ retryStatus < 300
         retryCleared415 == reqRejectedStatus[r] = 415 /\ retryStatus # 415 /\ retryStatus # 429 /\ retryStatus < 500
     IN  /\ gzipCache' = IF retrySucceeded \/ retryCleared415 THEN "unsupported" ELSE gzipCache
         /\ reqPhase' = [reqPhase EXCEPT ![r] = "done"]
         /\ UNCHANGED <<hostSupportsGzip, reqKind, reqKnownAtStart, reqRejectedStatus>>

Next ==
  \/ \E r \in Reqs, k \in {"valid", "bad400"} : StartRequest(r, k)
  \/ \E r \in Reqs : GzipReply200(r)
  \/ \E r \in Reqs : GzipReply415(r)
  \/ \E r \in Reqs : GzipReply400(r)
  \/ \E r \in Reqs : RetryReplyExpected(r)
  \/ \E r \in Reqs : RetryReplyTransient(r)

Spec == Init /\ [][Next]_vars

\* INVARIANT: A host that genuinely supports gzip is never permanently poisoned as "unsupported".
CapableHostNeverPoisoned == hostSupportsGzip => gzipCache # "unsupported"

====
