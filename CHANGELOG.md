# Changelog

All notable changes to pxpipe are documented here. This project adheres to
[Semantic Versioning](https://semver.org/) (pre-1.0: minor = features /
behavioral changes, patch = fixes).

## Unreleased

## 0.18.4 — 2026-12-02

### Fixed
- **ChatGPT Codex `prompt_cache_breakpoint` suppression and profile override** (#413, fixes #357): suppresses OpenAI API's `prompt_cache_breakpoint` field when compressing Responses requests targeting ChatGPT's Codex backend (`/backend-api/codex/*`, `Host: chatgpt.com`, or a resolved `chatgpt.com` upstream), preventing HTTP 400 errors on GPT profiles that default to `cacheBreakpoints: true` (`gpt-5.6-sol`, `gpt-6.1-sol`, `gpt-6-astra`), and honors boolean `cacheBreakpoints` overrides in `PXPIPE_GPT_PROFILES`.
- **Anthropic SSE input usage preservation** (#406, fixes #405): prevents output-only `message_delta` SSE events from overwriting `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens` captured in `message_start`, avoiding false 100% savings metrics and cold cache-busting repacks on Anthropic streaming sessions.

### Changed
- **Antigravity consumer ToS warning** (#412, #381): removes the `pxpipe warp -- agy` recommendation from `README.md` in favor of standard Gemini API keys (`generativelanguage.googleapis.com`) and surfaces prominent Google Terms of Service Section 6(b) warnings in `README.md` and the live dashboard when Cloud Code PA `/v1internal:*` traffic is detected.

## 0.18.3 — 2026-12-01

### Fixed
- **Session cache-liveness poisoning, gzip retry blacklisting, and carry-over anchor clobbering** (#403): fixes four state-machine bugs uncovered by TLA+ model checking with `everystate`. Guards `noteCacheOutcome` on `upstreamRes.ok && usage` so transient `529`/`503`/`429` responses and aborted streams no longer overwrite `lastCacheAlive` with `false` and trigger cold cache-busting repacks on the next turn; clears `cacheDead` in `noteCacheOutcome` when a concurrent request succeeds with a live cache read/write; poisons outbound gzip capability caching only when an uncompressed retry succeeds (`2xx`) or clears a `415` with a non-transient non-`415` response; and skips relocating the slab `cache_control` marker onto a carry-over history image that already carries a caller mid-history marker (preserving marker count and `1h` TTL). Adds TLA+ specs (`SessionCacheLiveness`, `GzipCapabilityCache`, `AnthropicCacheAnchor`) checked exhaustively and against real implementation traces in CI via `tests/formal-verification.test.ts`.

## 0.18.2 — 2026-11-30

### Fixed
- **Signed wire headroom, byte credit, and non-monotonic history trim** (#401): fixes edge cases from #399 where `imageHeadroom(info) <= 0` skipped history collapse once client images reached ~95 and `Math.max(1, …)` erased negative headroom deficits before adding collapsed-image credits. History collapse now passes signed raw headroom, credits collapsed client image bytes in `imageByteHeadroom` and `nearByteLimit`, enforces post-collapse hard count and byte admission before committing freeze state, scans backward across non-monotonic client-image credits with exact two-bucket page rounding, and adds regression tests.

## 0.18.1 — 2026-11-29

### Fixed
- **History collapse stalls on image-heavy sessions** (#399): client images inside the collapsed range were charged against the history image budget even though collapsing removes them from the wire. Long sessions with many screenshots drove the budget toward 0 and skipped collapse (`imageBudgetSkips`). The budget now credits back the native images in the range being collapsed.

## 0.18.0 — 2026-11-29

### Added
- **Codex CLI warp, WebSocket 426 fallback, and inbound zstd decompression** (#396): adds built-in `pxpipe warp` routing for `chatgpt.com/backend-api/codex/responses` (ChatGPT OAuth) alongside `api.openai.com/v1/responses` (API key), and resolves the upstream host automatically when `OPENAI_UPSTREAM` is unset. Matched warp WebSocket upgrades now return HTTP `426 Upgrade Required` so Codex CLI immediately falls back to full-context HTTP SSE instead of opaque WebSocket deltas, while unmatched upgrades (such as Claude Code `/remote-control`) continue splicing raw TLS directly to the real host. Node proxy paths decompress inbound `Content-Encoding: zstd` (and `gzip`/`deflate`/`br`) request bodies with bounded memory limits (`MAX_CONTENT_ENCODING_LAYERS` and `maxRequestBytes`); OpenAI Responses requests carrying `previous_response_id` or an unsupported encoding are recorded as server-side continuations or skipped cleanly, excluded from savings rollups, and surfaced with a dashboard warning.

### Fixed
- **Anthropic system `cache_control` prefix boundary** (#397): treats `cache_control` on multi-block Anthropic `system` arrays as a prefix marker rather than a per-block toggle, absorbing intermediate unmarked system blocks at or before the last marked block into the static slab while keeping blocks after the last marker live. Fixes low Opus savings on harnesses like OpenCode v2 that mark only the first and last system blocks while leaving project instructions and model identity unmarked in between. Standalone Claude Code OAuth identity blocks and per-turn billing-header-only blocks stay out of the slab, and `lastStaticSystemCacheControl` tracks earlier unmarked static blocks so a trailing marker on a dynamic-only block still relocates onto the rendered slab image.

## 0.17.1 — 2026-11-29

### Fixed
- **`pxpipe warp` turns off Claude Code Message Threads** (#394): Claude Code 2.1.281+ keeps first-party conversations in a server-side thread and sends only a `thread: {type: "continue"}` delta, so the proxy never saw the history and could not collapse it. `warp` hides the custom `ANTHROPIC_BASE_URL` that would have disabled threads client-side, so it now sets `CLAUDE_CODE_TETHER_LIVE=0` in the child unless the user already set it. The dashboard warns when thread continues still appear in recent requests. The variable is undocumented and may stop working.

## 0.17.0 — 2026-11-29

### Added
- **Automatic outbound gzip compression with fallback and capability cache** (#379): non-loopback JSON POST bodies of at least 16 KiB are automatically gzip-compressed when smaller, retrying once uncompressed on `415` (or `400`/`422` before gzip support is observed) and caching capability per origin+path. Loopback hosts and Cloudflare Workers skip outbound gzip; events record `outbound_gzip`, `outbound_raw_bytes`, and `outbound_wire_bytes`.
- **Model quality v2 evaluation receipts** (#361, #362, #363, #368, #370): added 237-call `profile-quality-v2` receipts for `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-4-neon` (registered in `GEMINI_MEASURED_PROFILES`), `gpt-6.2-astra`, and `gpt-6.2-sol`, and moved `claude-fable-5-1` and `claude-fable-5-2` to Tier 1 on their shipped spaced profile.

### Changed
- **Lossless indexed PNG encoding and faster rendering** (#378): uses `filter=None` and lossless 1/2/4-bit indexed `PLTE` PNG encoding for <=16-color pages, with native `toBase64` caching and bounded concurrency (4) for multi-page rendering.
- **Deferred Gemini `:countTokens` baseline probe** (#388): defers a single uncompressed `:countTokens` probe until upstream response headers return OK (skipping `/v1internal:*` and Cloudflare AI Gateway) and caches static-slab and tool-result fact sheets via `factSheetTextCached`.
- **Loopback proxy body cap and streaming** (#371): raises the Node loopback body cap to 64 MiB and streams oversized bodies through.
- **Dependencies** (#367, #353): bumped `gpt-tokenizer` from `4.0.0` to `4.1.2` and `pnpm/action-setup` from `6.1.0` to `6.1.1`.

### Fixed
- **Google Gemini prefix-caching epochs and live tail** (#374, #391, #375, #380, #377): seals completed history chunks append-only with a minimum 8-unit epoch size (`MIN_SEALED_EPOCH_UNITS`) so `witnessSpans` stay deterministic across cold/warm cache boundaries; keeps file-read tool results verbatim in the live tail; populates `systemSha8` and `firstUserSha8` for session grouping; skips blocking `:countTokens` probes on Cloud Code PA `/v1internal` routes.
- **Anthropic compaction boundary and `count_tokens` probes** (#390, #382, #369): preserves leading `tool_result` blocks and the compaction boundary when placing static slabs after server-side compaction; drops `anthropic-beta` values rejected by `/v1/messages/count_tokens` and records `baseline_probe_error`; excludes server-side `thread_continue` turns from measured savings (`partial: true`, `thread_continue: true`).
- **Cross-provider credential isolation and gateway routing** (#383, #389): strips Anthropic-shaped credentials (`sk-ant-*` in `Authorization` or `x-api-key`) on Google routes while preserving Google OAuth bearers and API keys; routes provider-prefixed `/openai/*` requests through `PXPIPE_GATEWAY_BASE_URL` when configured alongside separate Anthropic and OpenAI upstreams.
- **Pin command handling on OpenAI and Gemini wires** (#337, #387): strips pin commands from bare-string `input` on `/v1/responses` (not only array inputs) and avoids emitting empty text parts after stripping on OpenAI and Gemini wires.
- **Stats, schema stripping, `warp` stdout blocking, and `export` flags** (#376, #359, #392, #358): counts Google/OpenAI `cached_tokens` in session `cacheReadTokens` without double-counting input; preserves `dependentSchemas`/`dependentRequired`/`dependencies` maps keyed by annotation names during schema stripping; keeps the child process's inherited stdout blocking mode in `pxpipe warp` (preventing `EAGAIN` on piped stdout); rejects flag-shaped values for `--out` and `--model` in `pxpipe export`.

## 0.16.0 — 2026-11-11

### Added
- **Experimental GPT-6 profile for Codex, with aligned quality evals** (#273). Includes per-profile image detail overrides (GPT-6 selects `original` detail by default) and benchmarks for GPT 6.1 Sol, Grok 4.7, and GPT-6 Astra.
- **`claude-fable-5-2` evaluation** (#351). Arithmetic 100/100, gist 98/98, state 18/18, 0/16 confabulations.

### Changed
- **`claude-fable-5-1` and `claude-fable-5-2` render on the spaced profile (Spleen 5×8, +2px rows)** (#351). Only the original `claude-fable-5` reads the bare 5×8 cell. Dense hex, pure image (N=15): 5.1 `6/15 → 14/15`, 5.2 `7/15, 5/15 → 13/15, 11/15`. Gist stays 98/98 with 0/16 confabulations on both. Spaced pages cost more image tokens per page.
- **Upstream streams pass through without default proxy timeouts** (#347). `upstreamHeadersTimeoutMs` and `upstreamIdleTimeoutMs` default to `0`. Google `streamGenerateContent` buffers a whole `functionCall.args` object before emitting a chunk, so a legitimate long tool call looked idle and was cut. Clients and gateways already own these timeouts.

### Fixed
- **Mid-stream upstream aborts close the downstream response and keep a `stream_error` receipt** (#349). An upstream SSE abort after headers emitted `aborted`/`close` rather than `error`, so `pxpipe warp` left the client socket open until the client's stall watchdog fired.
- **Response headers flush immediately and proxy sockets set `TCP_NODELAY`** (#348). Headers were held until the first body chunk and small SSE frames were coalesced by Nagle across local hops.
- **Gemini: the active user prompt and mid-work interjections stay pinned across history collapse** (#341).
- **Responses: completed custom-tool history compresses as context grows; native factsheets are deduplicated within a request and priced correctly in the collapse gate** (#273).

## 0.15.1 — 2026-10-25

### Added
- **DeepSeek V4.1 Flash 1017 (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`) quality evaluation and 14px pilot receipts** (#329). Spleen 5×8 is illegible to DeepSeek V4.1 Flash (0/15 dense hex); at JetBrains Mono 14px (`84 cols`, `maxHeightPx: 768` to stay under Workers AI's 32-image request limit), it scores 100/100 novel arithmetic, 98/98 gist recall, 18/18 state tracking, 0/16 never-stated confabulations, and 8/15 dense hex. Kept eval-only via `PXPIPE_GPT_PROFILES` because DeepSeek's 98% native prompt-cache discount leaves negligible dollar savings at 14px density.
- **Model support tier matrix, Gemini 4 Argon (`15/15`) external 6-document benchmark, and `pxpipe warp` agent guide (`agy`, `omp`, `opencode`)** (#335). Clarifies Tier 1 full-fidelity readers (`gemini-4-argon` 15/15 pure-image hex, `gemini-3.6/3.7/3.8-flash` 14/15, June 2026 `claude-fable-5` 13/15) versus Tier 2 gist-only readers (`claude-opus-5-5` 3/15, `claude-fable-5-1` 6/15, `claude-opus-5` 2/15) and unsupported models (`claude-haiku-5-5`, `claude-sonnet-5-5`). Records the 6-document TokenSave pure-image evaluation on `gemini-4-argon` (93% planted hex, 90% planted numbers, 10/10 Korean `prose_ko`, 80% unplanted log `req=` IDs) and documents why the bounded factsheet remains enabled in production to disambiguate single-pixel `0`↔`8` glyph pairs at 5×8.

### Fixed
- **`pxpipe warp` matches default `:443` and `:80` ports on absolute-form requests, matching the `CONNECT` path** (#334). `URL.host` omits default ports, so a route pattern naming `api.anthropic.com:443/v1/*` or `example.com:80/v1/*` matched `CONNECT` (where `authority(host, port)` always includes the port) and silently missed identical requests arriving in absolute form. `handleAbsoluteForm` in `src/warp/connect.ts` now restores the implied default port (`443` for `https:`, `80` for `http:`) without double-bracketing IPv6 literals.
- **Forward requests with malformed `messages` / `input` array elements untouched instead of returning `502`** (#326). A `null` or primitive element inside `messages[]` (`/v1/messages`, `/v1/chat/completions`) or `input[]` (`/v1/responses`) previously threw an unguarded `TypeError` inside the transform and returned `502 {"error":"pxpipe transform failed"}`. All three entry points now bail out with `reason: 'invalid_messages'` / `'invalid_input'` and forward the original bytes untouched so the upstream API returns its normal `400`.
- **Honest baseline savings estimates under server-side thread continuations and self-busted image caches** (#328). `buildBaselineCountTokensBody` and `buildCacheablePrefixCountTokensBody` prepend synthetic `tool_use` blocks (`prependSyntheticToolUses`) when a server-side thread delta opens with an orphan `tool_result`, preventing `400` responses on `count_tokens` probes. `deriveBaselineWarmth` prices the text counterfactual warm on `cache_read === 0` when a fresh same-session prior (`< 300s`) with matching `model`, `system_sha8`, and `cache_prefix_tools_sha8` proves that pxpipe changed its own `cache_prefix_sha8`, charging self-inflicted image-cache misses to pxpipe rather than booking them as cold-text savings.
- **Dependency security maintenance.** Bumped `pnpm.overrides.undici` from `7.30.0` to `7.30.1` so `pnpm audit` passes with 0 vulnerabilities.

## 0.15.0 — 2026-10-18

### Added
- **Gemini 4 (`gemini-4-argon`, `gemini-4`, `gemini-4-flash`, `gemini-4-pro`) support, split `GEMINI_PROFILE` vs `GEMINI_LEGACY_PROFILE`, and adaptive Google history packing** (#322, #324). `GEMINI_PROFILE` (`gemini-4*`, `gemini-pro`, and future 4+ models) raises `history.maxImages` from 32 to 96 and uses `responsesMode: 'mixed'` (matching `CLAUDE_PROFILE`), while `GEMINI_LEGACY_PROFILE` (`gemini-3.x-flash*`) retains `maxImages: 32` and `responsesMode: 'pairs'`. `planGoogleHistory` now packs closed tool-call boundaries up to `READABLE_CHARS_PER_IMAGE` (~28k chars/page) instead of flushing a separate image every 8 turns, drops historical `thought: true` blocks from rendered history images, and unwraps `functionResponse.response.{content,output,result,error}` payloads in `compressGoogleToolResults` and `googleHistoryUnit` (~83% input token savings on multi-hundred-turn Gemini 4 sessions). Added the "Gemini 4" dashboard catalog chip and full Gemini 4 Argon benchmark receipts (100/100 novel arithmetic, 98/98 gist recall, 18/18 state tracking, 0/16 confabulations, 15/15 dense 12-char hex recall).
- **`GOOGLE_UPSTREAM` environment variable and `pxpipe warp` `NODE_EXTRA_CA_CERTS` propagation** (#323, #324). Sets an explicit Google AI Studio / Cloud Code upstream base URL when `ANTHROPIC_UPSTREAM` / `OPENAI_UPSTREAM` point at a different router, and passes `NODE_EXTRA_CA_CERTS` in `pxpipe warp` so child Node/Bun processes retain system and corporate root CAs alongside the warp leaf CA.
- **Claude Sonnet 5.5 (`claude-sonnet-5-5`) dashboard chip and benchmark evaluation results** (#298).

### Fixed
- **Tool-result imaging runs when the static slab is below its gate** (#321, fixes #320). On Claude Code >= 2.1.281 first-party thread continuation deltas (`thread: { type: "continue" }`), the 2-message delta carries only the billing header in `system` and no `tools`, hitting the `below_min_chars` early exit before Step 5b ran. `runHistoryCollapseAndFinalize` now invokes `compressToolResultsInPlace` after history collapse on both the main path and all four slab early-exit paths (`below_min_chars`, `image_budget`, `not_profitable`, `slabOverCount`/`slabOverBytes`) while preserving the slab diagnostic `info.reason`.
- **Separate the `↵` (`U+21B5`) hard-newline marker with a blank cell on each side** (#281, fixes #270). `padNewlineMarkers` in `src/core/render.ts` surrounds every `↵` marker with one blank cell on each side (` ↵ `) in `wrapLines` and `measureContentCols` (and skips re-padding pre-wrapped pages in `renderTextToPngsUncached`) so line-ending values and next-line identifiers never fuse into a single visual token.
- **Preserve long opening task contracts across multi-turn history collapse** (#250, fixes #233). `demoteProtectedHeadText` in `src/core/history.ts` uses `verbatimTaskText` (up to 4,000 chars) instead of `compactPreview` (300 chars) when an opening prompt exceeds `USER_TEXT_MAX_CHARS` (1,200 chars), keeping requirements beyond char 300 in Turn 0's tombstone when later user turns supersede `latestCollapsedUserPointer`.
- **Windows build `tsc` path resolution and `pxpipe warp` OS certificate store fallback** (#309, #308). `scripts/build.mjs` resolves `tsc` via `path.resolve(dirname(pkgPath), require(pkgPath).bin.tsc)` (`scripts/resolve-tsc.mjs`) instead of `new URL(..., 'file://').pathname` (which produced `/C:/...` on Windows). When no PEM root bundle file exists on disk (Windows), `src/warp/ca.ts` falls back to Node 22.15+/23.10+'s `tls.getCACertificates('system')` so `warp-ca-bundle.pem` includes OS root certificates.
- **Keep index-less streamed tool-call fragments in one `tool_use` block** (#264). `chatStreamEvent` in `src/core/messages-chat-bridge.ts` tracks `state.lastToolKey` so OpenAI-compatible providers that omit `index` on continuation `tool_calls` deltas append argument chunks to the active block instead of opening a new block per chunk.
- **Malformed request-shape guards across history, pin, and Google scanners** (#263, #262, #259). Guarded null/non-object content blocks in `isPinReply` (`src/core/pin.ts`), non-array `message.content` in `blocksToText` (`src/core/history.ts`), and null elements inside `content.parts` in `planGoogleHistory` (`src/core/google.ts`).
- **Test isolation and dependency maintenance** (#305, #304, #287, #319, #318, #317, #316, #315, #310, #290). Isolated `tests/node-security.test.ts` child processes with `PXPIPE_SESSION_STATE: 'off'`, fixed `cache_create_5m_tokens` / `cache_create_1h_tokens` assertions in `tests/tracker.test.ts`, updated default model scope comments in `src/core/applicability.ts`, and updated dev/CI dependencies (`vitest` 5.0.4, `vite` 8.3.4, `@napi-rs/canvas` 1.0.11, `@types/node` 26.6.5, `tsx` 4.23.15, `@cloudflare/workers-types` 5.20261011.1, `actions/setup-node` 7.1.0, `undici` 7.30.0, `sharp` 0.35.5).

## 0.14.0 — 2026-09-28

### Added
- **Session state survives proxy restarts** (#295). The freeze step is a pin:
  once a session's history is packed at a coarse grid it must never be
  re-rendered finer, or every history chunk re-keys and the provider bills the
  whole prefix as `cache_create`. The pin lived only in memory, so each restart
  let the next collapse pick a finer step. The Node host now saves the
  freeze-step floor and cache liveness to `~/.pxpipe/session-state.json` (mode
  0600, written to a temp file and renamed, debounced 250 ms, flushed on
  shutdown). `PXPIPE_SESSION_STATE=<path>` moves it and `0`/`off` turns it off.
  Records idle more than 24 h and malformed records are dropped on load. Core
  stays filesystem-free: hosts attach a store via
  `configureSessionStateStore()`.
- **`pxpipe warp` supports agy (Antigravity CLI)** (#271). Warp routes the
  Cloud Code (`daily-cloudcode-pa.googleapis.com/v1internal:*`) and
  `generativelanguage.googleapis.com` generate-content endpoints to the proxy.

### Changed
- **Opus 5.5 is on by default, and every non-Fable Claude model uses the
  spaced 5×8 profile** (#293). Opus 5.5 misread the bare 5×8 cell that Fable
  reads cleanly (84/98 gist). Adding 2px of row height fixes it (93/98 gist,
  0/16 confabulations, 100/100 arithmetic) and still costs about 1.9× less
  than text. `CLAUDE_SPACED_PROFILE` (312 cols, `cellHBonus: 2`) replaces the
  14px legible profile, which cost more than sending text and is removed.
  `claude-opus-5-5` joins the default scope, and `DEFAULT_EXPORT_COLS` goes
  from 172 to 312 to match. Exact 12-char hex recall stays weak (3/15, same as
  the dense control), so exact ids still come from the factsheet or a
  re-fetch.
- **Gemini is on by default for every version, and opt-out works again.** The
  built-in scope is now
  `PXPIPE_MODELS=claude-fable-5,claude-opus-5-5,gemini`; the `gemini`
  family base matches `gemini-3.6-flash`, `gemini-4`, `gemini-pro`, and future
  ids through the ordinary prefix rule. The Google gate in the proxy and the
  dashboard totals previously admitted any measured Gemini model whenever the
  allowlist was non-empty, which made `PXPIPE_MODELS=claude-fable-5` (and the
  dashboard chip) unable to turn Gemini off. That bypass is removed; the
  allowlist is the only gate. Dashboard: one "Gemini (all versions)" chip plus
  per-version chips for narrowing.
- `gpt-tokenizer` 3.4 → 4.0 (major), used for o200k token counts on the
  OpenAI and Google paths (#242).

### Fixed
- **Concurrent sessions no longer share one cache record.** `first_user_sha8`
  hashed the first text block of the first user message, which for omp is the
  same `<system-notice>` device inventory in every session (and for Claude Code
  the project's CLAUDE.md `<system-reminder>`). Every session in the project
  collapsed onto one key, so one session's `cache_create`/`cache_read` outcomes
  and freeze step drove the others' history-grid decisions: pages re-cut and
  re-keyed the image prefix as `cache_create`. The key now skips blocks that
  are wholly a `<system-notice>`/`<system-reminder>` envelope and uses the
  first prompt text before the first assistant turn. Dashboard session groups
  and the Claude Code transcript map use the same rule; events logged before
  the fix keep their old keys.
- **Provider-prefixed paths no longer double `/anthropic`.** With an
  `ANTHROPIC_UPSTREAM` ending in `/anthropic`, a client path of
  `/anthropic/v1/messages` was appended as-is:

  ```text
  Before: …/anthropic/anthropic/v1/messages
  After:  …/anthropic/v1/messages
  ```

  Both the main forward and the baseline `count_tokens` probe had this bug.
  The probe got a 403, so every row logged `baseline_probe_status: "failed"`
  and the dashboard reported 0% fewer tokens. Both now drop the duplicated
  segment when the base already ends with it.
- **`@pxpipe pin` works on the OpenAI and Google paths.** Pins were moved to
  the tail only for Anthropic requests; OpenAI Chat/Responses and Gemini
  requests now get the same relocation.
- **`pxpipe warp -- claude` works on native Windows** (#294). It failed with
  `spawn /bin/sh ENOENT`: `PATH` was split on `:`, `PATHEXT` was ignored, and
  `C:\…` paths weren't recognised as paths, so every lookup fell through to a
  `$SHELL -ic` fallback that defaults to `/bin/sh`. Resolution now handles
  `PATH`/`PATHEXT` per platform (only `.com`/`.exe`, since `spawn()` can't run
  `.cmd`/`.bat` without a shell) and skips the shell fallback when the shell
  itself can't run.
- **Google upstream selection only trusts known hosts** (#271). The `Host`
  header is parsed and matched exactly against the Cloud Code hostnames before
  routing, and trailing-slash stripping no longer uses a regex that could
  backtrack on long input.

## 0.13.2 — 2026-08-18

### Added
- `createProviderRouter`: explicit `/providers/<id>/<upstream-path>`
  multiplexing of several proxy configs behind one listener, exported from
  core. Provider ids are taken from the URL path only, never from headers or
  the body. No in-tree callers yet; groundwork for the Codex integration
  (#223, #224).
- **Rendered-page cache, now documented.** It landed in #158 and shipped in
  0.13.0 with no changelog entry, so this backfills it: identical render inputs
  return the identical pages instead of being re-rasterized, bounded by total
  retained bytes via `PXPIPE_RENDER_CACHE_BYTES`. Frozen history chunks are
  byte-identical across turns by design, so a long session was paying full
  render cost for pages that provably did not change.
- Live `render_cache` counters on `/proxy-stats`: `entries`, `bytes`,
  `max_bytes`, `hits`, `misses`, `evictions`, `oversized`. `renderCacheStats()`
  previously had no consumer outside the test suite. `oversized` counts renders
  larger than the entire budget, which are never stored — the failure mode a
  too-small budget produces, and one that otherwise looks identical to a
  permanently cold cache (#210).
- `PXPIPE_RENDER_CACHE_BYTES` is now readable on Workers. Bindings are not
  visible to core at module-init time, so the Worker entrypoint applies the
  budget per request through the new `setRenderCacheMaxBytes()`.

### Changed
- **Render cache keys are a domain-separated SHA-256 over length-prefixed
  inputs instead of the source text verbatim** (#210). The literal key held
  every rendered prompt in the heap as plaintext for the process lifetime, and
  sized each entry at roughly twice its source length — so a budget meant to
  bound retained *pages* spent most of itself on copies of the input. Entry
  overhead is now a constant 128 bytes. The pages themselves are still rendered
  images of the source: this removes plaintext retention, not content
  retention.
- **The default budget is 8 MiB on Workers, 64 MiB on Node.** Both runtimes
  previously took 64 MiB, which on a ~128 MiB isolate that also holds the
  request body, the decoded atlases and the framebuffers is most of the
  ceiling.

### Fixed
- `pxpipe warp` pointed `SSL_CERT_FILE`, `CURL_CA_BUNDLE` and
  `REQUESTS_CA_BUNDLE` at the pxpipe CA alone. Those variables replace the
  trust store, so every other HTTPS client in the warped session (gcloud,
  pip, gws) lost the public roots and failed verification. They now get
  `warp-ca-bundle.pem` = pxpipe CA + system roots; `NODE_EXTRA_CA_CERTS`
  keeps the CA-only file since Node appends (#245, #247).
- Gemini history collapse is capped at 32 images (was 72) to prevent
  vision-side TTFT stalls on long sessions.
- Claude Code's `cc_automode_session_rules` / `cc_automode_permissions` /
  `severity` / `category` blocks route into the dynamic tail instead of baking
  into the static slab image. On newer Claude Code builds they change between
  turns, which re-rendered every slab page each request and forced a full
  cache write per turn — the likely mechanism behind the repeated-429 loop in
  #234 (#236).
- `truncateForBudget` no longer over-truncates reflowed tool results. The
  per-segment row charge overstated visual rows ~6× on ↵-joined text (the
  renderer packs many segments per row), so a result that fit ~280k chars kept
  ~44k and wasted most of its image budget (#226).
- The render cache byte counter no longer drifts upward when two concurrent
  requests render the same content. Both miss (the lookup precedes the await),
  both store, and the second store previously added its bytes without crediting
  back the entry it replaced — so the counter climbed until it evicted a cache
  that was nowhere near its budget.
- Typecheck survives `@cloudflare/workers-types` 5.20260809.1, which added a
  global `declare const process: any` that clobbered `@types/node` —
  `process.exit()` stopped narrowing and `process.env` went untyped. The
  package left tsconfig `types`; `worker.ts` imports `ExecutionContext` as a
  module instead (#231).

## 0.13.1 — 2026-08-11

### Fixed
- Opus collapsed-history pages honor their 172-column profile instead of using
  the dense 312-column width. Pages are now 1556 px wide rather than 2816 px,
  avoiding server-side downscaling and the 2000 px many-image rejection (#220).

## 0.13.0 — 2026-08-09

### Added
- `pxpipe stats [--json] [--file <p>]` — offline summary of the events log with
  no proxy server running (restores after-the-fact analysis the dashboard only
  offers while live). Adds a measured-savings headline (`count_tokens` baseline
  vs real usage over probe-OK rows only); the same fields are exposed on
  `/api/stats.json` (#172).
- Per-content-class render geometry for collapsed history: static slab and
  tool-result pages keep dense geometry; conversation history can use a
  separate profile (#170).
- Documented routing to Novita's OpenAI-compatible endpoint via the existing
  `OPENAI_UPSTREAM` / `OPENAI_MODELS` mechanism (no new code path) (#166).

### Changed
- Misread-prone Claude models get legible history geometry by default instead
  of opt-in.

### Fixed
- The per-turn billing line is forwarded as a real HTTP header on the upstream
  request instead of being re-emitted into the body. Re-emitting placed
  volatile text inside the conversation, which leaked into imaged slabs and
  glued the billing line onto the next user message.
- Hardened credential and request handling on the proxy path (#167).
- The eval harness runs on Windows and no longer quotes prices for unknown
  models (#159).
- `build.mjs` resolves `tsc` via `typescript/package.json` instead of the
  removed `./bin/tsc` export, fixing builds on newer TypeScript.

## 0.12.1 — 2026-08-08

### Fixed
- The churning billing line is moved past the cache markers, so it no longer
  invalidates the cached prefix on every turn.
- Image budgeting counts decoded image bytes, not just image count, so many
  small images can no longer blow past the byte budget (#201).
- History is collapsed before tool results are imaged, so already-collapsed
  content is not re-imaged at full size (#198).
- `total_tokens` is classified as a dynamic block instead of cacheable
  content (#202).
- Inbound request bodies are bounded before allocating (#199).
- OpenAI-route credentials are decided by an explicit policy instead of
  header sniffing (#200).
- `restart` only stops the proxy serving this checkout's port, not every
  pxpipe on the machine (#205).

### Changed
- Docs state the model default the runtime actually applies (#203).

## 0.12.0 — 2026-08-06

### Fixed
- The per-turn billing header no longer lands in the cached prefix. It changed
  on every turn and sat ahead of the stable content, so each turn invalidated
  the prefix behind it and forced a full re-read. This was the dominant source
  of cache churn (#180, #161).
- Tag scanning walks by index instead of backtracking regexes, so a pattern
  that only matched the first occurrence no longer leaves later tags in the
  imaged slab (#176).
- Refusals and empty messages no longer force page breaks in OpenAI history
  collapse (#178).
- `keepTail:0` in mixed Responses collapse protected every message instead of
  none, defeating the collapse entirely (#154).
- System pins now appear in the Anthropic pin listing.
- `restart` no longer puts a `case` inside `$( )`, which breaks macOS bash 3.2.

### Added
- `warp` runs agents through a CONNECT proxy instead of overriding
  `ANTHROPIC_BASE_URL`, so agents that ignore the env var are still routed
  (#156).
- `warp` matches routes on host:port and accepts `--route` (#175).
- Pin commands are read from the system prompt, and pin instructions are
  placed where the model actually reads them (#155).

### Changed
- `claude-opus-5` is no longer in the default model list (#163).
- `warp` takes the child process down with it on exit.

### Security
- Added a disclosure policy, a threat model, and a CI audit gate (#164).
- Pinned trusted supply-chain inputs: actions by immutable SHA, exact Node and
  npm versions, `--frozen-lockfile --ignore-scripts`, and a release gate that
  verifies the tag matches `package.json` and descends from the default
  branch (#169).
- Bumped postcss to 8.5.24 (GHSA-r28c-9q8g-f849).

## 0.11.0 — 2026-07-25

### Changed
- Opt-in `gpt-5.6-sol` now uses native 14px JetBrains Mono at 84 columns. Its paid
  pilot preserved gist and guard checks, read 7/8 exact values, and produced no
  unsupported inventions; Sol remains off by default.
- Opt-in Grok 4.5 moves from Spleen 5×8/152 cols to native 14px/84 cols at
  maxH 512 (best rung on the JB Mono 8–16px blind sweep: 4/8 exact, 48% save).
  No rung was fully clean; Grok stays opt-in. Gate and vision math still use
  the measured 1000 tok/MPix rate on the new 764×≤512 geometry.

## 0.10.0 — 2026-07-22

### Added
- Gemini 3.6 Flash support through Google AI Studio, including static-context,
  tool-result, and completed-history compression. Gemini joins Fable 5 in the
  default model set after scoring 100/100 novel arithmetic, 98/98 gist recall,
  18/18 state tracking, and 14/15 controlled dense-hex reads.
- Messages-to-OpenAI Responses and Messages-to-Chat Completions bridges, plus
  exact-model routing to OpenAI and Cloudflare. Routed models appear through
  reversible Claude-safe discovery aliases and use provider-aware accounting.
- Completed tool-call rounds can now be compressed on Gemini and OpenAI while
  open calls, malformed protocol state, and the recent working tail stay native.

### Changed
- Opt-in `gpt-5.6-sol` now uses genuine 12px JetBrains Mono glyphs in a native
  8×13 cell at 84 columns, replacing 10px glyphs padded to an effective 9×12
  cell. The resulting full strip is 680px wide; its raw pilot scored 7/8 exact
  fields with one confabulation.
- A genuine 13px/8×14 Sol follow-up regressed to 2/8 aggregate exact fields and
  was rejected; production remains on the 12px/8×13 profile.
- Missing atlas glyphs are escaped as `[U+HEX]` instead of silently dropped.
- Models are instructed not to guess exact identifiers, paths, hashes, versions,
  or numbers that are visible only in an image and absent from the factsheet.
- Anthropic profitability and export reports now use the documented 28-pixel
  patch billing model instead of an area approximation.
- Dashboard savings compare the same measured requests, account for one-hour
  cache writes, and exclude current and legacy Google traffic from Claude-priced
  dollar totals.
- Dashboard model-scope changes persist in the Node config file across restarts.
- 4xx request and upstream error-body persistence is opt-in rather than enabled
  by default; telemetry, config, and debug files use private filesystem modes.
- Dashboard routes remain loopback-only even when the proxy API binds externally,
  and browser mutations reject cross-origin requests.
- Compatibility: removed the pre-1.0 `multiCol` SDK option and Worker setting;
  rendering is now single-column in every runtime.

### Fixed
- History-only OpenAI requests now receive the planned synthetic history
  images instead of rendering them and returning the original request.
- Gemini preserves full native tool documentation when static tool imaging is
  not profitable, even if history or tool-result compression still applies.
- Routed model discovery includes configured OpenAI and Cloudflare models and
  falls back to normal upstream discovery when no routed models are configured.
- Claude Code OAuth credentials never cross to the OpenAI upstream, appended
  system blocks stay live, deferred/native tools pass through safely, and
  schema stripping preserves `$schema` and draft-07 tuple items.
- Responses assistant text uses `output_text`, transactional factsheet anchors
  are retained, and Node stream/error handling no longer leaks listeners or
  crashes on drain errors.
- Dashboard model IDs are escaped before entering `hx-vals`.
- Windows builds no longer fail when invoking pnpm from the build script.

### Rendering
- The Spleen 5×8 `K` glyph now uses a diagonal-legged bitmap after a Fable 5 A/B
  reduced H/K errors from 47.2% to 18.7%, with no token-cost or geometry change.

### Known limitations / evidence
- **Model-level A/B validation (2026-07-19, `claude-fable-5`, direct API):**
  paired reads of identical seeded fixtures rendered with each atlas
  (2 arms × 8 pages × 3 reps = 48 reads; base `b754d95` vs this PR `ab063f2`).
  H/K per-char error 119/252 (47.2%) → 47/252 (18.7%); `K`→`H` confusions
  42 → 1; paired per-position McNemar exact p = 2.4e-07. No collateral
  regression: non-H/K error 32.2% → 31.7%, identical-image control pages at
  run-variance floor. Full write-up in
  [FINDINGS.md](FINDINGS.md) ("Update (2026-07-19)").
- Reproduce directly — no fixtures or screenshots needed:
  `npx tsx eval/glyph-matrix/demo-glyph.mts` prints the `K`/`H` bitmaps before
  (stock font) and after (shipped atlas) with their Hamming distance.
- The known `,`/`;` and `.`/`:` pairs remain 1 px apart and are out of scope; the
  new regression guard enforces d≥2 across letters and digits only.
- A production-faithful Gemini positional-retrieval sweep used the actual
  transformer and 6, 18, and 30 history images (within the 32-image cap).
  Pxpipe/raw row localization was 18/30 versus 17/30, semantic recognition was
  11/30 versus 13/30, and exact retrieval tied at 3/30. This is directional
  evidence, not a broad Lost-in-the-Middle win or loss; see
  `eval/gemini-profile/QUALITY_RESULTS.md`.

## 0.9.0 — 2026-07-14

### Changed
- `gpt-5.6-sol` is now opt-in rather than silently enabled. Its exact profile
  remains available when selected, and sibling 5.6 variants do not inherit it.
- Complete per-model render profiles now drive font atlas, cell spacing,
  geometry, style, history pages, and profitability math. Sol and opt-in Grok
  use native 14px JetBrains Mono (9×16); Grok keeps maxH 512 and the factsheet.
- Dashboard exposes the GPT model row and `?` controls now show accessible
  hover/focus tooltips.
- Dashboard overall totals now include only currently enabled models. Traffic
  from disabled models, including passthrough subagents, no longer affects the
  headline numbers; re-enabling a model restores its retained history.

### Fixed
- **Env relocation no longer re-surfaces model-identity lines as per-turn
  guidance.** The relocated `# Environment` block ("You are powered by …",
  "default to the latest and most capable Claude models") landed in the LAST
  user message every turn — exactly where the parent model picks subagent
  models — steering `Agent` calls to fable instead of haiku and *increasing*
  net cost for affected sessions. Root fix: a
  diff-based static/volatile split (`splitEnvByVolatility`) learns, per
  project (`claudeMdSha`), which env entries are byte-stable and promotes
  them into the imaged slab — identity/catalog lines are stable, so from a
  project's second session onward they ride the slab in their original
  system-derived position instead of the per-turn tail. The identity-line
  regex stays as a second layer for fresh sessions and churned entries.
  Guarantees preserved: first-ever sightings stay volatile (git state never
  bakes into a fresh session's image), the slab never re-renders mid-session
  (the static side is frozen byte-exact; a churned entry re-emits fresh text
  on the tail, superseding its stale slab copy, and demotes next session),
  and the no-user-message fallback (env stays in system) is unchanged.
  Stable entries now also stop paying live-text rates every turn; telemetry
  reports the split via `envStaticChars` / `envVolatileKeys`.

### Known limitations / evidence
- A direct `gpt-5.6-sol` raw-image pilot tested **both** the new JetBrains
  6×11/126-column profile and the old Spleen 5×8/152-column profile. Each scored
  0/4 exact identifiers with four unsupported invented values; 6×11 passed
  gist/guard, while 5×8 failed gist and passed the guard. One earlier paid setup
  attempt exhausted 512 output tokens as hidden reasoning and is recorded but
  excluded from scoring. The production fact-sheet still carries extracted
  identifiers verbatim. Sol is therefore removed from the built-in default
  scope while its exact profile remains available for explicit opt-in. A
  Sol-only effective 9×12/84-column candidate is locally rendered but has no
  model result yet. See `eval/sol-profile/RESULTS.md`.

## 0.8.0 — 2026-07-03

### Security
- Worker: deploying with an `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` override now
  requires `PXPIPE_WORKER_SECRET`; callers authenticate via the
  `x-pxpipe-secret` header. Without the secret the Worker returns 503 instead
  of proxying on your key.
- Node: dashboard binds to loopback (127.0.0.1) by default; set `HOST` to opt
  into all interfaces.
- Dashboard: JSON endpoints no longer send `access-control-allow-origin: *`.

### Fixed
- History imaging no longer teaches the model to skip `Read` calls.
- Fixed the pxpipe-vs-plain-Claude demo image link.

### Docs
- README cut to 217 lines — caveats deduped, benchmark prose moved to eval/
  links. Demo URLs pinned to 127.0.0.1 to match the loopback bind; demo
  details revised for Fable 5 and Opus 4.8.

## 0.7.2 — 2026-07-03

### Fixed
- **History collapse no longer truncates the opening task prompt.** When a
  long run pushed the opening user turn past the demotion boundary, the
  collapsed turn carried only a ~300-char preview
  (`LATEST_COLLAPSED_USER_PREVIEW_CHARS`) — the actual question could be cut
  off entirely, and the model answered from whatever fragment survived. The
  most recent collapsed user turn now rides along verbatim (up to
  `LATEST_COLLAPSED_USER_VERBATIM_CHARS`, default 4000). Verified end-to-end
  on the effective-context needle bench: with collapse actively engaged
  (10 turns demoted), the model reproduces the ground-truth answer exactly.
  (#7)

## 0.7.1 — 2026-07-03

### Fixed
- **Relocated env block is now wrapped in `<system-reminder>` tags.** The
  volatile `# Environment` text that pxpipe moves out of the cached system
  prefix used to be appended to the last user message as bare prose — on an
  empty or short user turn it could read as the user's entire message, and
  models would mis-attribute it ("your message consisted of environment
  metadata"). The block now carries an explicit provenance header
  ("Context relocated by pxpipe from the system prompt … not written by the
  user"), fixing attribution. No cache impact: the wrapper rides the volatile
  tail behind all cache breakpoints (~60 chars/request).

## 0.7.0 — 2026-07-03

### Added
- **Per-request telemetry: `stop_reason` + safety-flag logging.** Every proxied
  request now records how it ended, so refusal/classifier trips are measurable
  instead of anecdotal.
- **Headless bench:** multi-turn `claude -p` driver + `events.jsonl` scorer for
  fast, non-interactive A/B runs; plus a constant-cost render-style eval harness.
- **`PXPIPE_DUMP_DIR`** persists rendered PNGs per request for demo/debug
  inspection of exactly what the model saw.
- **Dashboard/factsheet:** one-time cache-create losses tagged in the recent
  table; factsheet carries occurrence counts with ticket-style codes.
- **Demos:** `claude-sonnet-5` arm support; fable arm runs `claude-fable-5[1m]`
  (1M ctx) to match opus/sonnet.

### Fixed
- **Imaged slab frozen at first render.** Volatile content (skill listings, cwd
  caches) stays out of the imaged prefix so turn-2 system sha matches turn-1 —
  no more silent cache-create churn between turns.
- **Volatile env text relocated behind all cache breakpoints** (not just the
  first), plus cross-session slab stability.
- **Refusal-classifier defusing:** provenance-framed slab banner and reworded
  tool-docs stub/header — eliminates spurious `reasoning_extraction` refusals
  on compressed context.
- **Render fit to 1568×728 (~1.15 MP)** on the Anthropic path for WYSIWYG
  glyphs (what we rasterize is what the model samples).
- Demo cost-ab arms run `--no-chrome` for reproducible token baselines.

### Removed
- `compressSchemas` knob (superseded by slab stability work).

### Docs
- **Fable 5 side-by-side demo** in the README with verified numbers from the
  recording — same two tasks, same answers: plain $42.21 / 96% context vs
  pxpipe $4.51 — plus the honest caveat (compressed arm needed one nudge for
  single-reply format) and the full attempt log in
  `demo/effective-context/ATTEMPTS.md`.
- Node transform hook documented as kill-switch only.

## 0.6.10 — 2026-06-30

### Fixed
- **Dashboard savings no longer invent phantom rows from cache *assumptions*
  about the text counterfactual.** Warmth for the imagined text path is now taken
  strictly from the **observed cache state** of the real request (`cr > 0` = warm,
  `cr === 0` = cold) instead of being inferred from the wall-clock cache TTL. Using
  TTL to claim text "would have been cached" while the actual image request read no
  cache was an unobservable counterfactual that could manufacture negative
  ("loss") rows — such as the reported "800%-worse" row — from cache assumptions
  rather than real token deltas. A completed same-prefix prior now only sizes the
  reused-vs-grown split; with none, full reuse is assumed (conservative). Threaded
  identically through the live `update()`, the JSONL `replay()`, and
  `aggregateSessions` so the dashboard and session views can't drift.
  (`baseline.ts`, `dashboard.ts`, `sessions.ts`)
- **Recent table surfaces imaging losses honestly** instead of hiding negative
  deltas as "—": losses render in red, and the headings are clarified as
  billing-equivalent input tokens ("Saved/lost"). (`dashboard/fragments.ts`)

## 0.6.4 — 2026-06-23

### Fixed
- **Anchor collapsed-history recency on the Anthropic path.** Two lightweight
  guardrails so the model doesn't resurface a stale low-N opening turn as the live
  request: (1) the synthetic history banner now adds "earlier turns may contain
  questions/tasks already answered later in this same history; do not reopen low-N
  turns unless the live text after this block asks you to"; (2) a bounded (~300-char)
  text pointer after the history images names the most-recent collapsed user turn
  (`<user t="N">…</user>`) so the model has a recency anchor in legible text, while
  still labeling it prior context. The pointer sits after the cache_control
  breakpoint, so it does not invalidate the frozen image cache. (`history.ts`)

## 0.6.3 — 2026-06-22

### Fixed
- **GPT autonomous agents no longer lose the live request to history imaging.**
  Autonomous GPT agents (OpenCode/gpt-5.5) send one human request then a long run of
  tool turns. The lone request is the oldest turn, so history collapse imaged it first
  and the model lost it — confabulating the request and drifting off-task (observed:
  editing a file instead of answering a compare question). Fix: the most-recent user
  turn *overall* is kept as legible text, spliced between before-pin and after-pin
  history images inside the synthetic user message; older user turns stay imaged (they
  must not look live). The `developer` guard now echoes the request verbatim. History
  stays imaged on both sides of the pin, so compression barely changes. Both Chat
  Completions and Responses paths. GPT support remains opt-in/WIP (hidden in the
  dashboard), so this does not affect the Anthropic path. (`openai-history.ts`,
  `openai.ts`)

  Cache safety (adversarially reviewed): the pin fires only when the latest user turn
  is *inside* the collapse range — otherwise it is already native text in the kept
  tail — so the pin's position is fixed across a run and the before/after section grid
  stays byte-stable. An undersized before-pin remainder merges into the previous
  section rather than emitting a sub-threshold (net-negative) image.

## 0.6.2 — 2026-06-22

### Fixed
- **GPT history image cap.** A hard cap (16) on GPT history images. Long OpenCode
  sessions could otherwise render 80+ images — token-cheap but slow enough that
  gpt-5.5 times out before first token. The cap images the oldest sections up to the
  limit and leaves the rest as text; no context dropped, no live tool state orphaned.
  (`openai-history.ts`)
- **GPT "live request" guard.** A `developer`-role note after the history image tells
  the model the image is prior context, not the current request — reinforcing the
  turn-index so a stale opening turn doesn't read as live. (`openai.ts`)
- **Honest cache math.** Savings are priced warm whenever a cache read was actually
  observed (`cache_read > 0`), even when pxpipe has no in-memory warmth prior (after a
  restart/eviction or on the first tracked turn). Pricing those turns cold billed the
  text counterfactual a 1.25× create on a prefix we know was cached — fabricating
  inflated "saved" rows. Applied across the live dashboard, its replay path, and the
  Sessions panel. (`dashboard.ts`, `sessions.ts`)

## 0.6.1 — 2026-06-21

### Fixed
- **GPT opening prompt no longer reads as the live request.** The static slab is now
  inserted as its own dedicated image item instead of being bundled onto the first
  real user message. That message stayed protected from collapse, so the opening
  prompt floated at the front as un-collapsed, live-looking text (right next to the
  slab image) — and gpt-5.x would answer it instead of the actual latest turn. The
  opening prompt is now collapsible, turn-indexed history like every other old turn;
  only the slab item is protected. Both Chat Completions and Responses paths.
  (`openai.ts`)

## 0.6.0 — 2026-06-21

Structure-through role attribution and a turn-index recency anchor for collapsed
history images, plus per-model GPT rendering profiles. The model now reads who
said each turn and how recent it is, instead of reconstructing it from a
flattened, role-ambiguous blob (which led it to resurface the opening turn as if
it were the live request).

### Added
- **Turn-index recency anchor.** Each collapsed turn serializes as `<user t="N">` /
  `<assistant t="N">` with an absolute turn index (larger N = more recent), so the
  model can distinguish turn 1 from turn 60 and stops treating the opening turn as
  the live request. Absolute (never relative) so frozen chunks stay byte-identical
  and keep hitting the prompt cache. Applied on both the Anthropic (`history.ts`)
  and GPT (`openai-history.ts`) paths.
- **colorByRole role tinting.** `<user>`/`<assistant>` tags in the history image are
  colored via a parallel "slot string" carried from serialize time, replacing the
  parse-back that miscolored a body quoting a literal tag. (`render.ts`)
- **Per-model GPT profiles (`gpt-model-profiles.ts`).** Vision-cost regime, strip
  width, and max image height per model id, retunable via `PXPIPE_GPT_PROFILES` (a
  JSON model-id-prefix map) without a code change. Built-ins are behavior-identical
  to the prior hardcoded values.

### Changed
- **↵-packing for sentinel-bearing content.** A pre-existing ↵ (U+21B5) in content
  is swapped to ⏎ (U+23CE) in render-prep so `reflow` packs newlines instead of
  bailing to a raw, unpacked render — common when the content is about pxpipe
  itself (rendered dumps, OCR). Render-only; originals are preserved.

### Fixed
- **Banner single source of truth.** The GPT intro/outro now alias the Anthropic
  constants in `history.ts` instead of being byte-copies, so the two paths cannot
  silently drift on turn-attribution wording.
- **Slot/text alignment.** `slotCopyBody` neutralizes literal slot-marker control
  chars to a width-equivalent control char (U+0003) instead of a space, which
  `minifyForRender` would strip as trailing whitespace and desync the slot from the
  text (smearing role colors).

## 0.5.0 — 2026-06-20

Cache-stable history-collapse imaging for both providers, with the then-named
GPT-5.6 model promoted
to the default imaged scope. Old conversation history collapses into rendered
PNG sections so the model reads a compact image instead of re-billed text, while
prompt caching and tool-call behavior are preserved.

### Added
- **GPT history collapse (`openai-history.ts`).** Append-only, o200k
  token-length sectioning. Sections seal only at a tool-closed boundary (the
  open call-id set is empty), so a `function_call` and its
  `function_call_output` never split across the collapse cut.
- **GPT + Anthropic dashboard rendering.** Per-family model toggles, persisted
  metrics, thumbnail-expired session UI, and reflow/newline handling.

### Changed
> Historical state for 0.5.0: the Sol promotion below was reversed in the
> current Unreleased changes after the 2026-07-09 raw-recall failures; the
> built-in default is now Fable-only.

- **Default imaged scope is now `claude-fable-5` + `gpt-5.6-sol`.** The model
  was originally recorded here as GPT-5.6; production traffic identifies the
  exact variant as `gpt-5.6-sol`. GPT-5.6 Sol is
  promoted from opt-in (0.4.0) to on by default. `gpt-5.5` and `claude-opus-4-8`
  stay opt-in: they degrade reading dense imaged history (gist drift), so
  silently imaging them by default is wrong. Promotion is gated on an OCR/recall
  threshold.
- **Anthropic cache contract (`history.ts`).** Append-only per-chunk rendering;
  `cache_control` markers are preserved/moved, never added; chunk boundaries
  align with caller marker seams for byte-stable prefix caching.
- **GPT image budget (`openai.ts`).** `detail:'original'` for gpt-5.x, flagship
  vision-multiplier fix, and a patch cap; schema-strip preserves real
  descriptions.
- **Savings accounting (`openai-savings.ts`).** Now computed on a
  `cached_tokens` + vision-token basis.

### Fixed
- **OpenAI 400 on long Responses-API sessions.** `"No tool call found for
  function call output with call_id ..."` no longer occurs — the tool-closed
  sectioning boundary keeps each `function_call`/`function_call_output` pair
  intact across the collapse cut.

## 0.4.0 — 2026-06-19

New library surface for harness authors, opt-in GPT-5.x / Responses API support,
and a round of dashboard-honesty and cache-correctness fixes.

### Added
- **Library API (`pxpipe/transform`):** `transformAnthropicMessages` now accepts
  `keepSharp` (pin specific blocks as text so the caller controls what stays
  legible) and `emitRecoverable` (a provenance-recovery channel surfaced on
  `info.recoverable`). New exported types `KeepSharpBlock`, `RecoverableBlock`.
- **Edge / Workers-safe packaging.** `process.env` access is `typeof`-guarded;
  `@napi-rs/canvas` moved to `devDependencies` (the atlas is baked at build time),
  so the runtime is pure-JS and runs on Node and Cloudflare Workers unchanged.
- **GPT-5.x family + Responses API (opt-in, off by default).** `isPxpipeSupportedGptModel`
  gates the `gpt-5`/`5.5`/`5.6`/`-mini`/`-nano` family; a 768 px portrait-strip
  render profile avoids OpenAI's mandatory shortest-side-768 downscale; an OpenAI
  vision-token cost model replaces the Anthropic 750 px/token math for the GPT
  path; `transformOpenAIResponses` compresses `/v1/responses` (Codex). Still gated
  off until the day-one OCR-fidelity eval on a released GPT-5.x model.

### Fixed
- **Cache anchor relocation.** The single cache breakpoint moved from the static
  slab onto the **last history image** (which sits after the slab in prefix order),
  so slab + history cache as one stable prefix — created once, then read at 0.1×.
  Previously the ~141k-token history image re-created at the 1.25× rate on warm
  turns, turning a real compression win into a net loss. Marker count is
  unchanged: pxpipe still never *adds* a breakpoint, only relocates the caller's.
- **Dashboard honesty.** The Details headline and the session hero now use
  cache-weighted tokens (matching the Saved column) instead of dividing the raw
  `count_tokens` baseline by sent tokens — which over-claimed "fewer tokens" even
  on requests that were a net loss after caching.
- **Restart restore.** Replayed rows now reconstruct the Saved delta and the
  Details breakdown from the persisted JSONL; image thumbnails are honestly marked
  expired rather than left blank.
- **CI:** regenerated `pnpm-lock.yaml` after the canvas dependency move
  (`--frozen-lockfile` had been rejecting every push).
- **Node:** clean exit on Ctrl+C during in-flight streams and idle keep-alive.

### Changed
- **Dashboard redesign:** light flame theme, plain-language hero, and per-request
  image-vs-text transparency (which context became an image, which stayed text).
- **Docs:** lead with token reduction rather than dollar savings (pricing is a
  side-effect of tokens saved); added `HISTORY_CACHE_MODEL.md`; large comment
  cleanup across the core (~1,640 lines trimmed) with deep math moved to docs.
- **Deps:** patched 6 advisories (vite, undici, esbuild).

## 0.3.1 — 2026-06-17

### Changed
- **Demo:** the side-by-side A/B clip moved to Google Drive (the committed copy
  was too low-res to read). The README keeps the preview thumbnail and links out
  to the video; the 8.9 MB video binary is no longer in the package/repo tree.

## 0.3.0 — 2026-06-17

Render-sizing overhaul, dashboard transparency, honest savings accounting, and a
multi-agent code review with five confirmed fixes. Reviewed at extra-high recall
(10 finder angles → verify → sweep).

### Changed
- **Render page ceiling raised to ~1932×1932.** Fable 5 / Opus 4.8 accept images
  up to 2576 px long edge / 4784 visual tokens, but a request with >20 images
  (pxpipe always sends many) is held to the stricter ≤2000 px/side rule — so the
  real ceiling is ~1932×1932 (1928×1928 = 69×69 = 4761 tokens). `MAX_HEIGHT_PX`
  1568→1932; dense tool/history pages now `DENSE_CONTENT_COLS=384` /
  `DENSE_CONTENT_CHARS_PER_IMAGE=92160` (1928×1928 full page) — fewer image
  blocks at the same OCR-validated 5×8 cell. The static slab is unchanged
  (313 cols / 1573×1280). Pages never trip a server-side downscale. Note: the
  larger per-page density uses the validated 5×8 cell and stays within
  Anthropic's pixel/token limits, but OCR legibility at this page size has not
  been independently re-eval'd (revert = the four render constants).
- **Opus is OFF by default.** Production scope defaults to **Fable-5 only**;
  Opus 4.8/4.7 are opt-in (they read imaged content at a measurable tax — see
  FINDINGS.md). Opt in via `PXPIPE_MODELS` or the dashboard chips.
- **Honest savings accounting.** Per-turn/session savings are the real
  `baseline_eff − actual_eff` with **no ≥0 floor** — a net-losing turn (e.g. a
  cache_create-heavy image rewrite) now reports the real loss instead of a
  fabricated 0. (Dashboard renders negatives explicitly.)

### Added
- **Dashboard "how your context works" panel** — per-request token flow
  (as-text → real) + the exact-char breakdown of what became images + a gallery
  of every rendered page, reached via a **"view"** link on each recent-requests
  row.
- **Flexible "compress models" chips** — the toggle set is the union of a model
  catalog (Fable 5, Opus 4.8/4.7, Sonnet 4.6, Haiku 4.5), the `PXPIPE_MODELS`
  env scope, and the currently-active scope, so any env-enabled model stays
  toggleable (off ↔ on). Runtime-only override of the compress scope.
- **Demos** — `demo/cost-ab/` (cost A/B on a real coding task) and
  `demo/effective-context/` (recall-at-scale needle test), each with a model
  arg: defaults to Fable, `a.sh opus` to override. Plus `eval/ab/` token-savings
  scripts.

### Fixed (from the code review)
- **Tool_result over-truncation (regression):** the paging/break-even gate and
  `truncateForBudget` predicted against the slab geometry (313 cols / 159 rows)
  while the dense renderer emits 384 cols / 240 rows — so large tool_results
  were truncated far earlier than the 10-image cap required, silently dropping
  output that would have rendered. The gate, paging budget, and image-count
  estimate now price the same page the renderer produces.
- **Garbled session headline:** a net-losing session showed "-7% fewer tokens";
  now phrased honestly as "N% more tokens".
- **Context-map "view" mis-resolution:** `contextHistory` capped at 30 while the
  recent table showed 50 rows, so older rows' "view" links silently showed the
  *latest* request's breakdown. Caps aligned; an evicted/unrecorded request now
  shows an explicit "no longer available" message instead of wrong data.
- **Multi-col token cap:** the multi-col width ceiling now respects the 4784
  visual-token limit at full page height (was bounded only by the 2000 px side
  limit, which could produce a 4968-token page that the API rejects).
- **Doc/code contradictions:** `baseline.ts` and caller comments no longer claim
  a ≥0 clamp the code intentionally doesn't apply.

### Docs
- Rewrote `docs/RENDER_SIZING.md` and updated `docs/TRANSFORM_INFO.md`,
  `README.md`, and in-code comments for the new ceiling and limits.
