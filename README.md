# pxpipe

**Cut coding-agent input tokens by rendering bulky context as images — the same system prompt, tool docs, and history, in a fraction of the tokens.**

An image's token cost is fixed by its pixel dimensions, not by how much text
is inside it. Dense content (code, JSON, tool output) packs ~3.1 chars per
image-token vs ~1 char per text-token on real Claude Code traffic. The
reader is the same vision channel that Anthropic's computer use already
relies on for screenshots. pxpipe is a local proxy that uses that channel
for context: it rewrites the bulky parts of each request into compact PNGs
before it leaves your machine. On the original June 2026 **`claude-fable-5`**
runs, that landed as a **~59–70% lower end-to-end bill** (10/10 SWE-bench Lite,
14/19 SWE-bench Pro, 13/15 dense hex). Since then, **Gemini 4 (`gemini-4-argon`)**
and **`claude-opus-5-6`** (+2px spaced rows) both reached **15/15** on pure-image dense hex
(with no factsheet in the benchmark), recovering from the dense-pixel regression in the 5.5
Claude releases (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` at 0/15–3/15 hex;
`claude-fable-5-1`/`5-2` reach 11/15–14/15 and `claude-sonnet-5-6` recovers to 9/15 pure-image
/ 15/15 with factsheet and 98/98 gist with +2px row spacing; see
[The honest part](#the-honest-part)). Durable token savings are measured
per-request against a free `count_tokens` counterfactual in
`~/.pxpipe/events.jsonl`.

This is what the model sees instead of text:

![example: a real `transformRequest` output: system prompt + tool docs reflowed into one dense page, instruction banner on top, ↵ marking original newlines](https://raw.githubusercontent.com/teamchong/pxpipe/main/docs/assets/example-render.png)

*~48k chars of system prompt + tool docs: ≈25k tokens as text, ≈2.7k image
tokens as this page. Real pipeline output; **Gemini 4 Argon (`15/15` pure-image hex, `100/100`
pure-image arithmetic)**, **Gemini 3.6–3.8 Flash (`14/15` hex)**, and original
**Fable 5 (`13/15` hex)** read renders like this at full fidelity, whereas later
Claude 5.5 releases do not and Fable 5.1/5.2 need +2px row spacing (see [model tiers](#the-honest-part)).*

![chart: characters a frontier context window holds, 2018–2026 — vendor text series including Grok 4.5; orange measured overlays are Fable 5 [1m] + pxpipe ~19.0M (4.8×) and Gemini 3.6 Flash + pxpipe ~21.3M (5.3×)](docs/assets/context-window-chars.png)

*Eight years of context growth, in characters. Every text line tops out near
~4M chars (a 1M-token window at ~4 chars/token); **Grok 4.5** is shown as a
text-window point only (500K). The orange overlays are the **same 1M
windows** read through pxpipe images — ~19.0M chars for Fable 5 (**4.8×**) and ~21.3M chars for Gemini 3.6 Flash (**5.3×** text capacity). Density is measured from a live render at
generation time, not hand-typed: regenerate with
`npx tsx scripts/gen-context-chart.ts`
([source](scripts/gen-context-chart.ts)).*

## Demo

**`claude-fable-5` (June 2026 release, 13/15 hex / 100/100 arithmetic reader) — plain left, pxpipe right:**

https://github.com/user-attachments/assets/1c8ee63a-fcd7-4958-917b-da788d718349

On original `claude-fable-5`, pxpipe counts an exact token **10/10** across 39 imaged filler files
(matches `grep` line-for-line), gets the multi-step ledger arithmetic right,
and ends the session at **$6.06** with context to spare (73.5k/1M) vs
**$42.21** at 96% full. Note: these headline Claude numbers are from **`claude-fable-5`**,
*not* `claude-opus-5-5`, `claude-sonnet-5-5`, or `claude-haiku-5-5`
(which regressed to 0/15–3/15 on dense pixel reading). One caveat visible in the clip: the pxpipe arm
needed a nudge to match the requested one-line output format.

## Try it (30 seconds)

```bash
npx pxpipe-proxy                                  # proxy on 127.0.0.1:47821
pxpipe warp -- claude                             # Claude Code (or: codex, omp, opencode)
```

Dashboard at <http://127.0.0.1:47821/>: tokens saved, every text→image
conversion side by side, kill switch, live model chips. Responses stream
normally — pxpipe compresses the *request* only, never the model's output.
Recent turns stay text; the system prompt, tool docs, and older bulk history
are imaged.

### `pxpipe warp`

```bash
pxpipe warp -- claude          # Claude Code
pxpipe warp -- omp             # omp (Anthropic Messages, OpenAI Responses, or Gemini API key)
pxpipe warp -- opencode        # OpenCode (or: codex, cursor-agent, or any shell alias)
```

> [!WARNING]
> **Antigravity (`pxpipe warp -- agy`) ToS risk:** Do **not** use `pxpipe warp -- agy` on a consumer Google Antigravity subscription you care about. Even though `warp` runs the real `agy` binary rather than extracting OAuth tokens, it intercepts `daily-cloudcode-pa.googleapis.com/v1internal:*` locally and rewrites outbound request bodies (converting text/history into PNGs), which likely violates Section 6(b) of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) ("modifying or bypassing the Antigravity runtime") and risks Antigravity access suspension. For Gemini 4 / 3.8 Flash compression without consumer-subscription risk, use a pay-per-token Gemini API key (`generativelanguage.googleapis.com`, e.g. via Google AI Studio, Vertex, or Cloudflare AI Gateway).

Zero base-URL overrides (`ANTHROPIC_BASE_URL` / `GEMINI_API_BASE` stay unset),
so Claude Code `/remote-control`, claude.ai connectors, and first-party gates
keep working. Full instructions in the dashboard.
Claude Code >= 2.1.281 keeps first-party conversations in a server-side Message
Thread and sends only the new delta each turn, so pxpipe never sees the history
and cannot image it. `warp` sets `CLAUDE_CODE_TETHER_LIVE=0` in the child to get
full request bodies back. Set the variable yourself before launching to
override it (`CLAUDE_CODE_TETHER_LIVE=1` keeps threads on). It is an
undocumented Claude Code variable and may change; the dashboard warns when
thread continues show up anyway.

Codex CLI defaults to WebSocket delta mode (`previous_response_id`) and
compresses ChatGPT-auth HTTP request bodies with `Content-Encoding: zstd`.
`pxpipe warp -- codex` (and direct-proxy Codex) answers matched WebSocket
upgrades with `HTTP 426 Upgrade Required` so Codex immediately switches to
full-context HTTP SSE for the rest of the session, routes
`chatgpt.com/backend-api/codex/*` to `chatgpt.com` automatically, and
decompresses inbound `zstd`/`gzip`/`deflate` bodies (Node >= 22.15 for `zstd`).
If a client still sends `previous_response_id` over HTTP or an unsupported
`Content-Encoding`, the dashboard warns.

Built-in default routes divert:

- `api.anthropic.com/v1/messages*` (Claude Code)
- `api.openai.com/v1/responses` and `chatgpt.com/backend-api/codex/responses` (Codex CLI / OpenAI Responses)
- `daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent*` and `:generateContent*` (`agy` / Antigravity CLI — consumer subscription ToS risk; see warning above)
- `generativelanguage.googleapis.com/v1beta/models/*:streamGenerateContent*` and `:generateContent*` (Gemini CLI / Google AI Studio)

When `agy` or a Gemini client runs **Gemini 4 / Helium** (`gemini-helium`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-4-pro`, `gemini-4-flash`), pxpipe automatically selects `GEMINI_PROFILE`: 312-col Spleen 5×8, 96-page history cap, and a compact factsheet alongside a vision encoder that reads dense 5×8 pages at **15/15** verbatim hex and **100/100** arithmetic directly from pixels.

Agents that reach their provider over a custom or local gateway base URL (such
as `omp` or `opencode` using an OpenAI/Cloudflare gateway, or `codex` on a local
port) can either point their provider `baseURL` at `http://127.0.0.1:47821` or
pass a `--route` rule (a rule that names a port matches only that port):

```bash
pxpipe warp --route '127.0.0.1:9090/v1/*=http://127.0.0.1:47821' -- codex
```

## Offline export (no proxy)

You can render text, files, or diffs to PNG pages without running the proxy or
connecting Claude Code:

```bash
npx pxpipe-proxy export src/
cat prompt.txt | npx pxpipe-proxy export --stdin
npx pxpipe-proxy export --git
```

If the package is installed, use `pxpipe export` instead of
`npx pxpipe-proxy export`.

Each run writes a fresh `pxpipe-export-XXXXXX/` output folder (the exact path
is printed when the command finishes) containing `page-*.png`, `factsheet.txt`,
`manifest.json`, and `prompt.txt`. Upload the PNG pages and paste the prompt
into image-upload clients such as Cursor when you want dense visual context
without running the proxy.

## The honest part

Not every vision encoder can read dense 5×8 bitmap glyphs. **Gemini 4 (`gemini-4-argon`) was the first model to score 15/15 on pure-image dense hex alongside 100/100 pure-image arithmetic, 98/98 gist recall, 18/18 state tracking, and 0/16 confabulations; `claude-opus-5-6` (+2px spaced rows) is the first Claude model to match 15/15 pure-image dense hex (with 100/100 arithmetic, 97/98 gist, 18/18 state, and 0/16 confabulations; bare 5×8 drops to 9/15).** Earlier 5.0/5.5 Claude releases (`claude-opus-5`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`) regressed sharply on dense pixel reading (0/15 to 3/15 on exact hex). `claude-fable-5-1` and `claude-fable-5-2` read 6/15 and 7/15 on the unspaced cell and 14/15 and 13/15 with +2px row spacing, and `claude-sonnet-5-6` recovers to 9/15 pure-image hex (15/15 with factsheet) plus 98/98 gist and 18/18 state on the +2px spaced profile.

| tier | models | dense hex (pure image, N=15) | gist (N=98) | arithmetic (N=100) | runtime status & guidance |
| --- | --- | ---: | ---: | ---: | --- |
| **Tier 1 — Full-fidelity readers** | `claude-opus-5-6` (+2px spaced rows) | **15/15** (15/15 w/ factsheet) | **97/98** | **100/100** | **On by default.** First Claude model to hit 15/15 pure-image dense hex on the spaced +2px profile (9/15 on bare 5×8); 18/18 state, 0/16 confabulations. |
| **Tier 1 — Full-fidelity readers** | `gemini-helium` | **14/15** (15/15 w/ factsheet) | **95/98** | **100/100** | **On by default.** 96-page history cap + compact factsheet; 15/15 dense hex with shipped factsheet. |
| **Tier 1 — Full-fidelity readers** | `gemini-4-neon` | **14/15** (15/15 w/ factsheet) | **95/98** | **100/100** | **On by default.** 96-page history cap + compact factsheet; 15/15 dense hex with shipped factsheet. |
| **Tier 1 - Full-fidelity readers** | `gemini-4-carbon` | **14/15** (15/15 w/ factsheet) | **96/98** | **100/100** | **On by default.** 96-page history cap + compact factsheet; 15/15 dense hex with shipped factsheet. |
| **Tier 1 — Full-fidelity readers** | `gemini-4-argon` (`gemini-4*`) | **15/15** | **98/98** | **100/100** | **On by default.** First model to hit 15/15 hex and 100/100 arithmetic on pure images; 96-page history cap + compact factsheet. |
| **Tier 1 — Full-fidelity readers** | `google/gemini-3.6-flash`, `3.7-flash`, `3.8-flash` | **14/15** | **98/98** | **100/100** | **On by default** (compact factsheet). ~5.0–5.3× text capacity. |
| **Tier 1 — Full-fidelity readers** | `claude-fable-5` (original June 2026) | **13/15** | **98/98** | **100/100** | **On by default.** SWE-bench Lite 10/10, SWE-bench Pro 14/19. |
| **Tier 1 — Full-fidelity readers** | `claude-fable-5-1`, `claude-fable-5-2` (+2px spaced rows) | **14/15** / **13/15** | **98/98** | **100/100** | **On by default** (spaced profile, ~25% more image tokens than bare 5×8; `5-2` scored 13/15 and 11/15 across two runs). |
| **Tier 2 — Gist & agentic history only** (not byte-exact on dense logs/JSON) | `claude-sonnet-5-6`, `claude-opus-5-5`, `claude-opus-5`, `grok-4.5` / `grok-4.6`, `gpt-5.6-sol` (all opt-in) | 0/15–9/15 | 83/98–**98/98** | 98/100–**100/100** | **Opt-in only — do not use for tool-less document/log extraction.** Safe in live agent sessions where recent turns stay text and the agent has tools (`Read`/`Grep`) to re-fetch exact IDs/numbers (`claude-sonnet-5-6` hits 98/98 gist, 18/18 state, 0/16 confabulations, 15/15 hex w/ factsheet, 9/15 pure-image). |
| **Unsupported — Do not image** | `claude-haiku-5-5` (`claude-haiku-*`), `claude-sonnet-5-5`, `claude-opus-4-8`, `gpt-6.1-sol`, `grok-4.7`, `gpt-6-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.3-astra`, `kimi-k3`, `glm-5.3-flash`, `deepseek-v4.1-flash-1017` | 0/15–9/15 | 14/98–98/98 | 36/100–100/100 | **Not in default scope** (or loses money after cache discount). Weak readers guess plausible wrong numbers/IDs or misbind factsheet tokens when tools are disabled. |

- **Independent 6-document benchmark (`TokenSave` / `johnisking` corpus — English/Korean/Japanese prose, JS code, 60-record JSON, 230-line log):** That benchmark tested only `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, and `claude-fable-5-1` with `--tools ""`, where `images only` scored **3/60 to 14/60** on planted hex IDs, **6/60 to 29/60** on planted numbers, **0/80** on unplanted log/JSON IDs, and **3/10** on Korean prose numbers (`94392` misread as `9392`). Running the exact same 6-document, 80-item benchmark on **`gemini-4-argon` pure images (no factsheet)** scores **28/30 (93.3%)** on planted hex IDs (**10/10** on English + Code, **10/10** on Korean `prose_ko` including `94392` exact, **5/5** on Japanese hex), **27/30 (90.0%)** on planted numbers, and **13/20** on unplanted JSON/log items (including **4/5** on unplanted 230-line log `req=` IDs where all four Claude models scored 0/20).
- **We tested removing the factsheet on Gemini 4 (`68/80` pure-image) — and put it back:** Because `gemini-4-argon` scored **15/15** on our 12-char `verbatim-hex` benchmark and **100/100** on pure-image arithmetic, we tested removing the text factsheet completely (`factSheetFormat: 'none'`) on the 6-document TokenSave corpus. Even at 85% overall (`28/30` planted hex, `27/30` planted numbers), 5 of the 12 pure-image misses were single-pixel `0`↔`8` / `6`↔`8` substitutions inside 22-char `req_<18-hex>` strings (`req_709b2b8ff97e92994a` → `req_709b2b0ff97e92994a`) or `30141` → `38141`. In Spleen 5×8, `0` and `8` differ by one interior pixel. When a strong reader (`gemini-4-argon` or `claude-fable-5`) reads the image, it already sees which ticket/row goes with which value and uses the bounded 96-token factsheet to disambiguate `0` vs `8` (recovering the planted misses to **30/30** hex and **29/30** numbers), so we kept the factsheet in production. On weak readers (`opus-5-5`, `sonnet-5-5`, and unspaced `fable-5-1`), the model cannot read the image rows at all, so it guesses pairings from the factsheet and fails 0/80 on any ID past the 96-token cap ([FINDINGS.md](FINDINGS.md), 2026-10-25 entry).
- **Escape hatch:** subagents on non-allowlisted models pass through as text — route byte-exact work there (`CLAUDE_CODE_SUBAGENT_MODEL=claude-sonnet-4-6`, or `model: sonnet` in agent frontmatter), or narrow `PXPIPE_MODELS` (e.g. `PXPIPE_MODELS=gemini,claude-fable-5`) if you want a smaller subset than the Tier 1 default.
- **Real work (measured on `claude-fable-5`):** SWE-bench Lite pilot **10/10 both arms** at −65% request size; SWE-bench Pro **14/19 ON vs 15/19 OFF** at −60%, verdicts agree 18/19, and the single split re-resolved 3/3 on replication — run-to-run variance, not compression. Small n; receipts in `eval/`. Later Claude releases (`opus-5-5`, `sonnet-5-5`, and `fable-5-1`/`5-2` on bare 5×8) have weaker dense-cell pixel recall than `claude-fable-5`; `fable-5-1`/`5-2` recover with +2px row spacing.
- **Workload-dependent.** Wins on token-dense content (~1 char/token), loses money on sparse prose (~3.5 chars/token); a profitability gate (calibrated on N=391 production rows) images only where the math wins.
- **Client-dependent.** Savings track uncached bulk the client still re-sends as text. Claude Code re-sends system + tools + history on `/anthropic/messages` and typically lands ~60–70%. Details and measured splits: [docs/CACHING_AND_SAVINGS.md](docs/CACHING_AND_SAVINGS.md).

<details>
<summary><strong>Configuration, `PXPIPE_MODELS`, and per-model rendering details</strong></summary>

- **Model scope:** default `PXPIPE_MODELS=claude-fable-5,claude-opus-5-6,gemini`. All Tier 1 full-fidelity readers (Fable 5, Opus 5.6, and Gemini) are on by default. The `gemini`
  base covers every Gemini id (3.6/3.7/3.8 Flash, Pro, 4, Helium, 5, and future
  versions); to opt Gemini out, drop `gemini` from `PXPIPE_MODELS` or click the
  chip off. All Tier 2 gist-only models (`claude-sonnet-5-6`, `claude-opus-5-5`, `claude-opus-5`, Sol, **Grok**) and experimental models (Sonnet 5.5, GPT 5.5) are opt-in only (dashboard chips or
  `PXPIPE_MODELS`). Haiku is never enabled. The exact Sol id still matters: sibling variants such as
  `gpt-5.6-terra` do not inherit Sol's allowlist or render profile. `PXPIPE_MODELS=off` disables
  imaging. Everything else passes through byte-identical. On the GPT path,
  tool definitions stay native JSON and no Anthropic `cache_control`
  markers are used. Responses history compression recognizes completed
  `function_call`/`function_call_output` pairs, including OpenCode's parallel
  calls-then-outputs rounds: only old closed rounds are imaged atomically;
  every open call and malformed/orphan state remains native. The base profile
  keeps the newest six completed pairs and allows 32 images; Sol keeps one pair
  and allows 64 images, while Grok allows 24 images. Opt-in long-session
  coverage can be changed (defensive cap 100) with
  `PXPIPE_GPT_HISTORY_MAX_IMAGES=48` after validating the provider's request cap.
- **`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-opus-5-5` & `claude-opus-5`:** all four render at spaced 5×8 (+2px row height, ~25% more image tokens than Fable's layout, still ~50%+ live savings). `claude-opus-5-6` (Tier 1) is on by default as a full-fidelity reader (15/15 pure-image dense hex on +2px spaced rows, 100/100 arithmetic, 97/98 gist, 18/18 state, 0/16 never-stated; bare 5×8 drops to 9/15). `claude-sonnet-5-6` (Tier 2, opt-in) sweeps the shipped profile suite (100/100 arithmetic, 98/98 gist, 18/18 state, 0/16 never-stated, 15/15 hex w/ factsheet) with 9/15 pure-image dense hex. `claude-opus-5-5` (Tier 2, opt-in) is gist/reasoning only (94/98 gist, 100/100 arithmetic, 0/16 never-stated, 3/15 dense hex; 2/15 on Opus 5). Details: [FINDINGS.md](FINDINGS.md).
- **Per-model rendering:** Gemini 4 (`GEMINI_PROFILE`) uses 312-column, 1568×728 5×8 Spleen with 96 max history pages, `mixed` history grouping, and a compact factsheet; Gemini 3.x uses the same 5×8 canvas with a 32-page cap. Claude uses 312-column 5×8 Spleen (dense for original Fable 5, +2px row spacing for Fable 5.1/5.2 and Opus/Sonnet). Opt-in `gpt-5.6-sol` and Grok use native 14px JetBrains Mono glyphs in a 9×16 cell, 84 columns, and a 764px full-width strip.
  [Sol receipts](eval/sol-profile/QUALITY_RESULTS.md) and
  [profile evidence](docs/MODEL_RENDER_PROFILES.md).
- **Grok 4.5 / 4.6 (opt-in):** native 14px / 84 cols / maxH 512 (100/100 arith, 97/98 gist).
  Off by default (dense hex still 0/15). History uses mixed collapse so Codex
  assistant messages between tool rounds still image. Enable with
  `PXPIPE_MODELS=claude-fable-5,grok-4.6` or the dashboard chip.
  [eval/grok-density/QUALITY_RESULTS.md](eval/grok-density/QUALITY_RESULTS.md).

</details>

## Benchmark results and receipts

### Model quality

This matrix shows coverage as well as scores. `—` means the model was not run
on that test; it does not mean zero. **Every `dense hex (N=15)` score is a pure-image read with NO factsheet** (12-char hex IDs looked up by `dur_ms` across 80-line JSON event-log PNGs). Arithmetic uses novel random-number
problems. Gist, state, and never-stated probes share one corpus. Never-stated
is confabulations, so lower is better. The **numbers at** column is the render
geometry the row's scores were measured at; a model's shipped profile can
differ (Sol and Qwen ship the measured 14px/84 geometry, but their broad-suite
numbers predate it).

| model | numbers at | arithmetic (N=100) | gist (N=98) | state (N=18) | never-stated (N=16) | dense hex, pure image (N=15) | profile provenance and receipts |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `gemini-helium` (default) | Spleen 5×8, 312 cols (shipped) | **100/100** | **95/98** | **18/18** | **0/16** | **14/15** | profile-aligned v2 suite (100/100 pure-image arithmetic; 15/15 hex with compact factsheet, 14/15 pure-image): [quality results](eval/model-quality/results/gemini-helium/QUALITY_RESULTS.md) |
| `gemini-4-neon` (`xhigh` via `agy`) | Spleen 5×8, 312 cols (shipped) | **100/100** | **95/98** | **18/18** | **0/16** | **14/15** | profile-aligned v2 suite (100/100 pure-image arithmetic; 15/15 hex with compact factsheet, 14/15 pure-image): [quality results](eval/model-quality/results/gemini-4-neon/QUALITY_RESULTS.md) |
| `gemini-4-carbon` (default) | Spleen 5×8, 312 cols (shipped) | **100/100** | **96/98** | **18/18** | **0/16** | **14/15** | profile-aligned v2 suite (100/100 pure-image arithmetic; 15/15 hex with compact factsheet, 14/15 pure-image): [quality results](eval/model-quality/results/gemini-4-carbon/QUALITY_RESULTS.md) |
| `gemini-4-hydrogen` (`xhigh` via `agy`) | Spleen 5×8, 312 cols (shipped) | **100/100** | **95/98** | **18/18** | **0/16** | — | profile-aligned v2 suite (100/100 pure-image arithmetic; 15/15 hex with compact factsheet): [quality results](eval/model-quality/results/gemini-4-hydrogen/QUALITY_RESULTS.md) |
| `gemini-4-argon` (default) | Spleen 5×8, 312 cols (shipped) | **100/100** | **98/98** | **18/18** | **0/16** | **15/15** | shipped Gemini 4 profile; 100/100 pure-image arithmetic & 15/15 pure-image hex: [quality results](eval/gemini-profile/QUALITY_RESULTS.md) |
| `google/gemini-3.6-flash`, `3.7-flash`, `3.8-flash` (default) | Spleen 5×8, 312 cols (shipped) | **100/100** | **98/98** | **18/18** | **0/16** | **14/15** | current shipped Gemini 3.x profile: [quality results](eval/gemini-profile/QUALITY_RESULTS.md) |
| `claude-opus-5-6` (default) | Spleen 5×8, 312 cols, +2px rows (shipped) | **100/100** | **97/98** | **18/18** | **0/16** | **15/15** | profile-aligned v2 suite (100/100 pure-image arithmetic; 15/15 hex both pure-image and with factsheet on spaced +2px, 9/15 on bare 5×8): [quality results](eval/model-quality/results/claude-opus-5-6/QUALITY_RESULTS.md) |
| `claude-fable-5` (default) | Spleen 5×8, 312 cols (shipped) | **100/100** | **98/98** | **18/18** | **0/16** | 13/15 | June 2026 production profiles: [arithmetic + hex](FINDINGS.md), [gist/state/guards](eval/gist-recall/) |
| `claude-fable-5-1` (default) | Spleen 5×8, 312 cols, +2px rows | **100/100** | **98/98** | **18/18** | **0/16** | **14/15** | spaced profile; was 6/15 hex and 95/98 gist on the unspaced Fable 5 cell. Arithmetic measured unspaced, not rerun: [arithmetic](eval/sol-profile/), [dense hex](eval/verbatim-15/), [gist/state/guards](eval/gist-recall/) |
| `claude-fable-5-2` (default) | Spleen 5×8, 312 cols, +2px rows | **100/100** | **98/98** | **18/18** | **0/16** | 13/15 | spaced profile; 13/15 and 11/15 over two hex runs, was 7/15 and 5/15 on the unspaced Fable 5 cell. Arithmetic measured unspaced, not rerun: [arithmetic](eval/model-quality/), [dense hex](eval/verbatim-15/), [gist/state/guards](eval/gist-recall/) |
| `claude-sonnet-5-6` (opt-in, gist-only) | Spleen 5×8, 312 cols, +2px rows (shipped) | **100/100** | **98/98** | **18/18** | **0/16** | 9/15 | profile-aligned v2 suite (100/100 pure-image arithmetic; 15/15 hex with factsheet, 9/15 pure-image on spaced +2px, 4/15 on bare 5×8): [quality results](eval/model-quality/results/claude-sonnet-5-6/QUALITY_RESULTS.md) |
| `claude-opus-5-5` (opt-in, gist-only) | Spleen 5×8, 312 cols, +2px rows | **100/100** | 94/98 | 17/18 | **0/16** | 3/15 | spaced profile (Opus 5.5+); hex measured at dense geometry: [arithmetic](eval/sol-profile/), [gist/state/guards](eval/gist-recall/), [dense hex](eval/verbatim-15/) |
| `claude-opus-5` (opt-in) | Spleen 5×8, 312 cols (shipped) | **100/100** | 94/98 | 17/18 | **0/16** | 2/15 | current profile: [arithmetic](eval/gsm8k/), [gist/state/guards](eval/gist-recall/), [dense hex](eval/verbatim-15/) |
| `claude-sonnet-5-5` (opt-in, not recommended) | Spleen 5×8, 312 cols, +2px rows | **100/100** | 85/98 | 12/18 | **0/16** | 2/15 | spaced profile, opt-in via `PXPIPE_MODELS`; 6 state misses are wrong final values/counts, 7 gist misses answered UNKNOWN: [arithmetic](eval/sol-profile/), [gist/state/guards](eval/gist-recall/), [dense hex](eval/verbatim-15/) |
| `grok-4.5` (opt-in) | JetBrains Mono 14px, 84 cols (shipped) | **100/100** | **97/98** | 17/18 | **0/16** | 0/15 | native 14px/84 quality suite (live profile); [quality](eval/grok-density/QUALITY_RESULTS.md), [native-sweep](eval/grok-density/native-sweep/RESULTS.md) |
| `grok-4.6` high (opt-in) | JetBrains Mono 14px, 84 cols (shipped) | **100/100** | **97/98** | 17/18 | **0/16** | 0/15 | native 14px/84, reasoning high; [quality](eval/grok-profile/QUALITY_RESULTS.md) |
| `gpt-5.6-sol` (opt-in) | Spleen 5×8, 152 cols; **ships 14px/84** | 98/100 | 83/98 | 17/18 | 4/16 | 0/15 | broad suite predates the shipped 14px profile; 14px pilot: 7/8 exact, 0 inventions, gist/guard pass: [pilot](eval/sol-profile/README.md) |
| `claude-opus-4-8` (historical) | Spleen 5×8, 312 cols (historical) | 93/100 | 77/98 | **18/18** | **0/16** | 0/15 | historical profile: [arithmetic](eval/gsm8k/), [gist/state/guards](eval/gist-recall/), [dense hex](eval/needle-haystack/) |
| `moonshotai/kimi-k3` (unsupported) | Spleen 5×8, 152 cols (generic default) | 79/100 | 84/98 | 15/18 | 1/16 | 0/15 | generic GPT profile, no measured geometry of its own: [quality results](eval/sol-profile/KIMI_K3_QUALITY_RESULTS.md) |
| `qwen-3.8` (`@cf/qwen/qwen3.8-27b`, opt-in) | Spleen 5×8, 152 cols; **ships 14px/84** | 98/100 | 72/98 | 11/18 | **0/16** | 0/15 | broad suite predates the shipped 14px profile; 14px pilot: 8/8 exact, 0 inventions, 11/15 hex: [pilot & quality](eval/qwen-profile/QUALITY_RESULTS.md) |
| `glm-5.3-flash` (`@cf/zai-org/glm-5.3-flash`, unsupported) | Spleen 5×8, 152 cols (default fallback, nothing shipped) | 36/100 | 57/98 | 6/18 | **0/16** | 0/15 | 5×8 is illegible to GLM (0/15 hex); 14px pilot: 10/15 hex, all misses single-glyph confabs, guards 0/16: [pilot & quality](eval/glm-profile/QUALITY_RESULTS.md) |
| `deepseek-v4.1-flash-1017` (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`, unsupported) | JetBrains Mono 14px, 84 cols (pilot, nothing shipped) | **100/100** | **98/98** | **18/18** | **0/16** | 0/15 | 5×8 is illegible to DeepSeek V4.1 (0/15 hex); 14px pilot: 100/100 arith, 98/98 gist, 18/18 state, 0/16 guards, 8/15 hex: [pilot & quality](eval/deepseek-profile/QUALITY_RESULTS.md) |
| `gpt-6.1-sol` (opt-in) | Spleen 5×8, 152 cols; **ships 14px/84** | **100/100** | 20/98 | 9/18 | **0/16** | 0/15 | 5×8 collapses on dense history (20/98 gist); 14px/84 suite: 100/100 arith, 96/98 gist, 18/18 state, 15/15 hex with factsheet: [5×8](eval/model-quality/results/gpt-6.1-sol-5x8/QUALITY_RESULTS.md), [14px](eval/model-quality/results/gpt-6.1-sol/QUALITY_RESULTS.md) |
| `grok-4.7` high (opt-in) | Spleen 5×8, 152 cols; **ships 14px/84** | 85/100 | 14/98 | 5/18 | **0/16** | 0/15 | 5×8 collapses on dense history (14/98 gist); 14px/84 suite: 100/100 arith, 98/98 gist, 18/18 state, 14/15 hex with factsheet: [5×8](eval/model-quality/results/grok-4.7-5x8/QUALITY_RESULTS.md), [14px](eval/model-quality/results/grok-4.7/QUALITY_RESULTS.md) |
| `gpt-6-astra` low (unsupported) | Spleen 5×8, 152 cols (`original` detail) | 97/100 | 26/98 | 7/18 | **0/16** | 2/15 | v2 aligned suite (`high` detail: 98/100 arith, 25/98 gist, 6/18 state, 5/15 hex): [quality results](eval/model-quality/results/gpt-6-astra/QUALITY_RESULTS.md) |
| `gpt-6.2-astra` low (unsupported) | Spleen 5×8, 152 cols (`original` detail) | 98/100 | 24/98 | 6/18 | 3/16 | 7/15 | v2 aligned suite (237 calls); weak gist recall and 3 never-stated inventions: [quality results](eval/model-quality/results/gpt-6.2-astra/QUALITY_RESULTS.md) |
| `gpt-6.2-sol` low (unsupported) | Spleen 5×8, 152 cols (`original` detail) | **100/100** | 40/98 | 9/18 | **0/16** | 7/15 | v2 aligned suite on 5×8 fallback (237 calls); weak dense gist recall (40/98): [quality results](eval/model-quality/results/gpt-6.2-sol/QUALITY_RESULTS.md) |
| `gpt-6.3-astra` low (unsupported) | Spleen 5×8, 152 cols (`original` detail) | 99/100 | 31/98 | 3/18 | **0/16** | 9/15 | v2 aligned suite (237 calls); best GPT dense hex so far (9/15, 0 confabulations), weak dense gist/state recall: [quality results](eval/model-quality/results/gpt-6.3-astra/QUALITY_RESULTS.md) |

### Native-profile cost check

Offline export of the same deterministic 454,045-character dense record corpus
through each complete profile produced:

| model profile | pages | text estimate | image tokens | savings |
|---|---:|---:|---:|---:|
| Claude, Spleen 5×8 | 17 | 122,715 | 23,856 | 80.6% |
| Sol, JetBrains Mono 14px | 45 | 122,715 | 65,424 | 46.7% |

The text estimate uses 3.7 characters/token; image tokens use each model's
provider formula and actual rendered page dimensions. These figures establish
profile cost on this corpus, not a universal workload savings rate. Sol's paid
fixtures estimated 42% while reading 7/8 exact with no unsupported inventions.

The runs use different transports and profile generations, not one identical
image geometry. Fable and Opus use Claude; Gemini 3.x, Argon, Carbon, and Helium use
Google AI Studio while Gemini 4 Hydrogen and Neon use `agy` CLI (`AGY_CLI=1`); Sol and Grok use
Codex Responses; Kimi K3 uses Cloudflare's OpenAI-compatible transport. All
`dense hex (N=15)` scores are pure-image reads with no factsheet.
Current production profiles include the adjacent bounded factsheet on runtime requests;
historical or pure-image exceptions are identified in the linked evaluation.

### Model-specific evaluations

These are not cross-model comparisons. Every unlisted model is **not run**.

| test | model | result | evaluation and receipts |
| --- | --- | --- | --- |
| SWE-bench Lite | `claude-fable-5` | pxpipe 10/10; text 10/10; −65% request size | [paired pilot](eval/swe-bench/) |
| SWE-bench Pro | `claude-fable-5` | pxpipe 14/19; text 15/19; −60% request size | [paired pilot](eval/swe-bench-pro/) |
| production-history row localization | `google/gemini-3.6-flash` | text 17/30; pxpipe 18/30 | [positional retrieval](eval/gemini-profile/QUALITY_RESULTS.md#production-history-positional-retrieval) |
| production-history exact row | `google/gemini-3.6-flash` | text 3/30; pxpipe 3/30 | [positional retrieval](eval/gemini-profile/QUALITY_RESULTS.md#production-history-positional-retrieval) |

The SWE-bench runner is Claude Code/Fable-specific; no other model has an ON/OFF
run. Gemini's positional-retrieval sweep is directional evidence, not a general
Lost-in-the-Middle result.

### Capacity / density (how many chars per vision-token?)

Measured by rendering this repo’s dense fixture through the real pipeline and
pricing pixels at each family’s vision rate. Multiplier = measured
chars/vision-token ÷ 4 (prose text baseline). Not a model-quality score.

| family | window | as text (@4 c/tok) | as pxpipe images | density | multiplier |
|---|---:|---:|---:|---:|---:|
| **`claude-fable-5[1m]`** (default) | 1M | ~4.0M | **~18.9M** | ~18.9 c/vt (exact 28px patches) | **~4.7×** |
| **`google/gemini-3.6-flash`** | 1M | ~4.0M | **~20.1M** | ~20.1 c/vt (1,078 tok/page) | **~5.0×** |
| **`claude-opus-5`** | 1M | ~4.0M | **~18.9M** | ~18.9 c/vt (resolves to Fable 5’s geometry) | **~4.7×** |

Regenerate: `npx tsx scripts/gen-context-chart.ts` · chart PNG
[`docs/assets/context-window-chars.png`](docs/assets/context-window-chars.png).

The older GSM8K result is omitted because its training-data contamination can
hide image misreads; the linked arithmetic evaluations use novel numbers.

## How it works

```
model id ──► render profile ──► wrap/reflow bulk context ──► PNG[] + bounded factsheet
```

The proxy handles Anthropic Messages, OpenAI Responses and Chat Completions,
and Google `generateContent` requests. It rewrites eligible bulk into image
blocks and forwards the provider-native request, or bridges Anthropic Messages
to a configured OpenAI-compatible provider. On Anthropic, the static prefix and
prompt-cache boundary are preserved. Model-specific profiles control geometry,
factsheets, history retention, and profitability, so sparse prose stays text.
Events log to `~/.pxpipe/events.jsonl`.

## Library use (no proxy)

```ts
import { renderTextToImages, transformAnthropicMessages } from "pxpipe-proxy";

const { pages } = await renderTextToImages(toolResultText);     // pages[i].png: Uint8Array
const { body, applied, info } = await transformAnthropicMessages({
  body: requestBytes,
  model: "claude-fable-5",
});
```

`options.keepSharp(block)` pins blocks as text; `options.emitRecoverable`
returns the originals of imaged blocks. Pure-JS runtime (Node and
edge/Workers); `@napi-rs/canvas` is build-time only. Full API:
`src/core/index.ts`.

<details>
<summary><strong>Offline stats (no proxy): <code>pxpipe stats</code></strong></summary>

The live dashboard shows savings while the proxy is running. To read the same
event log **after the fact** — with no server up — summarize it straight from
disk:

```bash
pxpipe stats                   # human report from ~/.pxpipe/events.jsonl
pxpipe stats --json            # same aggregate as machine-readable JSON
pxpipe stats --file /path/to/events.jsonl
```

Alongside request counts, compression ratios, latency percentiles, and
cache-hit rates, the report prints a **measured savings** headline —
`count_tokens` of the original body versus real usage, over probe-measured rows
only (unmeasured requests are excluded, never counted as zero). This is a
**raw-token** figure (cache reads at face value, not cost-weighted), so it is
deliberately a different quantity from the dashboard's cost-weighted saved %.
Point it at a non-default log with `--file`, or set `PXPIPE_LOG`.

Exit codes: `0` report printed, `1` events file not found, `2` file present but
no valid events. `pxpipe stats --help` prints usage.

</details>

## Development

```bash
pnpm install && pnpm test
pnpm run build                # regenerates dist/
```

Windows is community-supported: primary development targets macOS/Linux, and Windows-specific fixes rely on contributor PRs (thanks @makoribrian).

## FAQ

<details>
<summary><strong>Is the headline end-to-end, or only on the requests you touched?</strong></summary>

End-to-end, the whole bill. Most compression tools report savings only on
the input slice they touched, which flatters the number. The end-to-end
denominator is *every* production request: the small ones pxpipe correctly
left untouched, all cache writes and reads, and all output tokens (which the
proxy never compresses). On a 13,709-request snapshot that was 59% ($100 →
~$41); a later 8,904-compressed-request trace measured ~70%. Compressed-only
runs higher (~72–74%) and is quoted separately, never as the headline. The
exact figure is workload-dependent — reproduce it on your own log.

</details>

<details>
<summary><strong>How is the math measured?</strong></summary>

Both sides of the same request, at the same moment. For every `/v1/messages`
POST the proxy fires a free `count_tokens` probe on the original uncompressed
body (the counterfactual) in parallel with the real forward, and reads
Anthropic's actually-billed usage block off the response. Both land in the
same row of `~/.pxpipe/events.jsonl`, so there is no turn-count or
run-to-run confound. Dollar conversion uses Fable 5 list ratios: input ×1.0,
cache write ×1.25, cache read ×0.1, output ×5. Cache pricing is applied
identically to both sides, so the caching discount cancels and cannot be
double-counted as "savings". Re-derive it yourself from the events log: the
formula and field names are documented in `src/core/baseline.ts`.

</details>

<details>
<summary><strong>What does it actually compress?</strong></summary>

Three kinds of *input* blocks, each behind a profitability gate:

1. large `tool_result` bodies (file reads, command output, logs) above
   ~6k chars of token-dense content
2. older collapsed history: turns behind the live tail get re-rendered as
   image pages, recent turns always stay text
3. the static cacheable system prompt + tool docs slab; appended non-cacheable
   system blocks stay live text so host custom instructions keep system-level
   salience

Everything else passes through byte-identical: your messages, recent turns,
the model's output (it is the response, the proxy never touches it), sparse
prose, and anything too small to win. Model defaults and detailed results are
listed under [model support](#the-honest-part) and
[benchmarks](#benchmark-results-and-receipts).

</details>

<details>
<summary><strong>Has it ever failed for real, outside the benchmarks?</strong></summary>

Yes, once in weeks of daily use: the model recalled a person's name from
imaged chat history and got it confidently wrong. No error, just a
plausible wrong name. That is the documented failure mode: exact strings
in imaged content are not byte-safe. Coding sessions tolerate this because
the agent re-reads files before editing; pure chat recall has no such check.
This failure mode is measured, not anecdotal:
[the legibility audit](docs/LEGIBILITY-AUDIT-2026-07-01.md) quantifies
exact-string recall off rendered pages (blind reads top out at 63% on dense
identifiers, with every miss predicted by a glyph-confusability matrix) and
documents the shipped mitigations — page geometry clamped to the API's
resample cap so billed pixels actually reach the vision encoder, and selected
identifiers (SHAs, numbers) riding alongside as text.

</details>

<details>
<summary><strong>Why are misses silent confabulations instead of read errors?</strong></summary>

Because model vision is not OCR: the image becomes patch embeddings, never
discrete characters, so there is no per-glyph confidence to fail loudly
on. When pixels underdetermine a glyph, the language prior fills the gap
with something plausible. Mechanism and receipts:
[docs/NOT-OCR.md](docs/NOT-OCR.md).

</details>

<details>
<summary><strong>Didn't DeepSeek-OCR show this doesn't hold up in practice?</strong></summary>

No: it proved the channel works, using an encoder/decoder pair trained for
the job. The skepticism dates from October 2025, when no stock production
model could read dense renders; that changed with June 2026 `claude-fable-5` (13/15
pure-image verbatim hex vs 0/15 on prior Opus) and Gemini (`14/15` on Gemini 3.6–3.8
Flash, **`15/15` on Gemini 4 Argon** pure-image), even as later Claude 5.5
and Fable 5.1 releases regressed to 2/15–6/15. Timeline and per-model
numbers: [docs/NOT-OCR.md](docs/NOT-OCR.md).

</details>

<details>
<summary><strong>Why does the README read like an AI wrote it?</strong></summary>

Because one did. Most of this repo's commits — the code and the docs — were
authored by Opus/Fable agent sessions running behind pxpipe itself, reading
their own collapsed history as image pages while they worked.

</details>

## Additional limitations

- PNG encoding adds latency to large requests before they leave.
- ASCII/Latin-1 well tested; CJK works but conservatively.

## Research status

Current as of October 2026. Exact recall at 5×8 density is bottlenecked by the
model's vision encoder, not just font tweaks: repainting `K` reduced Fable 5's
H/K confusion from 47.2% to 18.7% ([FINDINGS.md](FINDINGS.md), 2026-07-19),
while later Claude releases (`claude-fable-5-1` at 6/15, `claude-fable-5-2` at 7/15 on the same cell,
14/15 and 13/15 with +2px rows; `claude-opus-5-5` at
3/15, `claude-sonnet-5-5` at 2/15) regressed relative to June 2026
`claude-fable-5` (13/15). Conversely, **Gemini 4 (`gemini-4-argon`)** cleared the
5×8 resolution tripwire at **15/15** pure-image dense hex, **100/100**
pure-image arithmetic, and **93% / 90%** pure-image hex/number recall on the 6-document TokenSave corpus; we tested removing the factsheet on Gemini 4 and kept it after observing single-pixel `0`↔`8` substitutions in 22-char `req_` IDs ([FINDINGS.md](FINDINGS.md), 2026-10-25 entry).

Effective-context benefits remain unproven. The production-history results
above are directional evidence, not a general context-window or long-task
accuracy claim.

## Community projects

Third-party projects listed here are not maintained or supported by pxpipe.

- [pxpipe-windows](https://github.com/DivyeshPatro/pxpipe-windows) — Windows support for `pxpipe mitm` (node-forge CA in place of openssl, Task Scheduler autostart).
- [OmniGlyph](https://github.com/diegosouzapw/OmniGlyph) — A community-maintained project derived from pxpipe and used by [OmniRoute](https://github.com/diegosouzapw/OmniRoute).
- [pxpipe-go](https://github.com/evan-choi/pxpipe-go) — A Go port of pxpipe's core with a CLI wrapper, standalone proxy, and embeddable library for Anthropic Messages and OpenAI Chat/Responses.

## License

MIT.
