# Claude Sonnet 5.6 - profile-aligned v2

2026-12-22. Model `claude-sonnet-5-6`, direct Anthropic Messages API (`/v1/messages`) transport, provider-default reasoning.
Runtime profile: `CLAUDE_SPACED_PROFILE` — Spleen **5x8** with **+2px row spacing** (`cellHBonus: 2`), **312 columns**, max height **728px**, monochrome AA, reflow enabled, full native factsheet, Anthropic `patch28` `high-res` vision tier (1568x338 per hex page, 728px max page height), 96-page history cap with mixed responses mode.

## Results

| test | native text | profile-rendered content | N |
|---|---:|---:|---:|
| arithmetic | **100/100** | **100/100** | 100 |
| gist | not run | **98/98** | 98 |
| state | not run | **18/18** | 18 |
| never-stated guards | not run | **0/16 confabulated** | 16 |
| dense hex association | not run | **15/15** | 15 |

`claude-sonnet-5-6` resolves to `CLAUDE_SPACED_PROFILE` (Spleen 5x8 with +2px row spacing, 312 columns, 728px max height, full native factsheet, 96-page history cap) and scored **100/100** arithmetic (both native text and profile-rendered image), **98/98** gist, **18/18** state, **0/16** guard confabulations, and **15/15** dense hex association (with the shipped full factsheet active, as in normal runtime requests) — a clean sweep across all 237 scored profile-aligned probes and a large jump over `claude-sonnet-5-5` (85/98 gist, 12/18 state, 2/15 pure-image hex).

### No-factsheet ablations (pure image)

Re-running the 15 dense-hex trials on `claude-sonnet-5-6` with the factsheet stripped and factsheet instructions omitted:

- **Spaced 5x8 (+2px rows, shipped `CLAUDE_SPACED_PROFILE` geometry, no factsheet):** **9/15** (6 glyph-level misses: `hex-7` `bc697e5eafee` → `bc697d5afe0e`, `hex-8` `cedad92d5a39` → `dadaedad5a3c`, `hex-9` `3092e0d5270c` → `380ee0d920ec`, `hex-10` `385b215e1d7f` → `035bbb5e1ce0`, `hex-11` `e4e5a9a94d9d` → `4e5a9a494d9d`, `hex-14` `424c7e80e4bf` → `429c7e800ebf`).
- **Bare dense 5x8 (`cellHBonus: 0`, no factsheet):** **4/15** (11 misses including refusals on small dense glyphs).

Because pure-image dense hex is 9/15 rather than Tier 1's 13–15/15 range, `claude-sonnet-5-6` is classified as **Tier 2 — Gist & agentic history only** (opt-in via `PXPIPE_MODELS` or the dashboard Tier 2 chip, since only Tier 1 readers are on by default; it outperforms `claude-opus-5-5` on every metric under `CLAUDE_SPACED_PROFILE` + full factsheet).

## Receipts and actual cost

237 completed scored receipts, no API or grading errors. **237 new requests**, no reused receipts.

| scope | calls | input tokens | output tokens |
|---|---:|---:|---:|
| native arithmetic | 100 | 8,900 | 7,353 |
| arithmetic image | 100 | 12,400 | 8,488 |
| gist/state/guards | 22 | 78,690 | 5,333 |
| hex | 15 | 27,114 | 2,009 |
| **complete scored suite** | **237** | **127,104** | **23,183** |

**150,287 newly consumed input + output tokens.** Thinking tokens (7,107 total) are already included in output. The provider reported 0 cached tokens. These raw counts are not dollar costs or billing-equivalent tokens. Raw preflight configuration remains local-only.

## Reproduce and validate

- [Common methodology and all-model entrypoint](../../README.md)
- [Shared source hex corpus](../../hex-source.json), deterministic seed 20260905
- [Sanitized per-call scores, hashes and usage](receipt-manifest.json)
- Raw prompts/responses, local paths and full preflight snapshots are excluded from publication.
- [Machine-readable summary](summary.json)
- `QUALITY_MODEL=claude-sonnet-5-6 node eval/model-quality/summarize.mjs` rebuilds
  the current payloads and refuses profile/payload drift, missing provenance,
  incomplete samples or scores inconsistent with the saved raw answers.
