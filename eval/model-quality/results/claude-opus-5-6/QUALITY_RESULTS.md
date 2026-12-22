# Claude Opus 5.6 - profile-aligned v2

2026-12-22. Model `claude-opus-5-6`, direct Anthropic Messages API (`/v1/messages`) transport, provider-default reasoning.
Runtime profile: `CLAUDE_SPACED_PROFILE` — Spleen **5x8** with **+2px row spacing** (`cellHBonus: 2`), **312 columns**, max height **728px**, monochrome AA, reflow enabled, full native factsheet, Anthropic `patch28` `high-res` vision tier (1568x338 per hex page, 728px max page height), 96-page history cap with mixed responses mode.

## Results

| test | native text | profile-rendered content | N |
|---|---:|---:|---:|
| arithmetic | **100/100** | **100/100** | 100 |
| gist | not run | **97/98** | 98 |
| state | not run | **18/18** | 18 |
| never-stated guards | not run | **0/16 confabulated** | 16 |
| dense hex association | not run | **15/15** | 15 |

`claude-opus-5-6` resolves to `CLAUDE_SPACED_PROFILE` (Spleen 5x8 with +2px row spacing, 312 columns, 728px max height, full native factsheet, 96-page history cap) and scored **100/100** arithmetic (both native text and profile-rendered image), **97/98** gist, **18/18** state, **0/16** guard confabulations, and **15/15** dense hex association (with the shipped full factsheet active, as in normal runtime requests). Of the 98 answerable gist probes, 97 were answered accurately; the single miss was `gist-work-9` (`retry budget`: answered `4500` vs gold `4540`).

### No-factsheet ablations (pure image)

Re-running the 15 dense-hex trials on `claude-opus-5-6` with the factsheet stripped and factsheet instructions omitted:

- **Spaced 5x8 (+2px rows, shipped `CLAUDE_SPACED_PROFILE` geometry, no factsheet):** **15/15** (0 misses — first Claude model to hit 15/15 pure-image dense hex, matching `gemini-4-argon`).
- **Bare dense 5x8 (`cellHBonus: 0`, no factsheet):** **9/15** (6 misses: `hex-0` `007653054bdf` → `007653954bdf`, `hex-5` `ab19c1c0b778` → `c419c1c0b778`, `hex-7` `bc697e5eafee` → `bc6975eafee7`, `hex-9` `3092e0d5270c` → `3092eed5270c`, `hex-10` `385b215e1d7f` → `385b2151ed7f`, `hex-11` `e4e5a9a94d9d` → `e45a9a94d9d4`).

`CLAUDE_SPACED_PROFILE` (`+2px` row spacing) remains required for Tier 1 pure-image fidelity on `claude-opus-5-6`: removing row spacing drops pure-image dense hex from 15/15 to 9/15.

## Receipts and actual cost

237 completed scored receipts, no API or grading errors. **237 new requests**, no reused receipts.

| scope | calls | input tokens | output tokens |
|---|---:|---:|---:|
| native arithmetic | 100 | 8,900 | 5,970 |
| arithmetic image | 100 | 12,400 | 5,665 |
| gist/state/guards | 22 | 78,690 | 1,485 |
| hex | 15 | 27,114 | 453 |
| **complete scored suite** | **237** | **127,104** | **13,573** |

**140,677 newly consumed input + output tokens.** Thinking tokens (924 total) are already included in output. The provider reported 0 cached tokens. These raw counts are not dollar costs or billing-equivalent tokens. Raw preflight configuration remains local-only.

## Reproduce and validate

- [Common methodology and all-model entrypoint](../../README.md)
- [Shared source hex corpus](../../hex-source.json), deterministic seed 20260905
- [Sanitized per-call scores, hashes and usage](receipt-manifest.json)
- Raw prompts/responses, local paths and full preflight snapshots are excluded from publication.
- [Machine-readable summary](summary.json)
- `QUALITY_MODEL=claude-opus-5-6 node eval/model-quality/summarize.mjs` rebuilds
  the current payloads and refuses profile/payload drift, missing provenance,
  incomplete samples or scores inconsistent with the saved raw answers.
