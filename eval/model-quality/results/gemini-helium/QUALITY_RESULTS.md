# Gemini Helium - profile-aligned v2

2026-12-20. Model `gemini-helium`, Google AI Studio `generateContent` transport, provider-default reasoning.
Runtime profile: Spleen **5x8**, **312 columns**, max height **728px**, monochrome AA, reflow enabled, compact native factsheet, flat vision regime (`flat`, 1120 default / 1078 exact at 1568x728), 96-page history cap with mixed responses mode.

## Results

| test | native text | profile-rendered content | N |
|---|---:|---:|---:|
| arithmetic | **100/100** | **100/100** | 100 |
| gist | not run | **95/98** | 98 |
| state | not run | **18/18** | 18 |
| never-stated guards | not run | **0/16 confabulated** | 16 |
| dense hex association | not run | **15/15** | 15 |

`gemini-helium` resolves to `GEMINI_PROFILE` (Spleen 5x8, 312 columns, 728px max height, compact native factsheet, 96-page history cap) and scored **100/100** arithmetic (both native text and profile-rendered image), **95/98** gist, **18/18** state, **0/16** guard confabulations, and **15/15** dense hex association (with the compact factsheet active, as in normal runtime requests). Of the 98 answerable gist probes, 95 were answered accurately; all three misses were numeric `RETRY BUDGET` probes in `gist-work2` (`gist-work2-1`: `UNKNOWN` vs gold `1330`; `gist-work2-2`: `UNKNOWN` vs gold `4570`; `gist-work2-4`: `120ms` vs gold `9120`), where lowercase `Nms` durations fall below the factsheet's 6-digit number threshold and are not indexed by the factsheet.

### No-factsheet ablation (pure image)

Re-running the 15 dense-hex trials on `gemini-helium` at the same 312-column Spleen 5x8 geometry with the compact factsheet stripped and factsheet instructions omitted scored **14/15** (`hex-1` gold `a4982c9c67d5` read as `34982c9c67d5`, a single-glyph `a` vs `3` substitution on the leading character), so `GEMINI_PROFILE` retains `factSheetFormat: 'compact'`.

## Receipts and actual cost

237 completed scored receipts, no API or grading errors in the final saved dataset (four `gist` calls initially returned malformed or looping JSON arrays and were retried cleanly). **237 new requests**, no reused receipts.

| scope | calls | input tokens | output tokens |
|---|---:|---:|---:|
| native arithmetic | 100 | 8,600 | 36,819 |
| arithmetic image | 100 | 106,600 | 55,754 |
| gist/state/guards | 22 | 52,126 | 95,768 |
| hex | 15 | 33,789 | 32,762 |
| **complete scored suite** | **237** | **201,115** | **221,103** |

**422,218 newly consumed input + output tokens.** Reasoning tokens (202,700 total) are already included in output. The provider reported 0 cached tokens. These raw counts are not dollar costs or billing-equivalent tokens. Raw preflight configuration remains local-only.

## Reproduce and validate

- [Common methodology and all-model entrypoint](../../README.md)
- [Shared source hex corpus](../../hex-source.json), deterministic seed 20260905
- [Sanitized per-call scores, hashes and usage](receipt-manifest.json)
- Raw prompts/responses, local paths and full preflight snapshots are excluded from publication.
- [Machine-readable summary](summary.json)
- `QUALITY_MODEL=gemini-helium node eval/model-quality/summarize.mjs` rebuilds
  the current payloads and refuses profile/payload drift, missing provenance,
  incomplete samples or scores inconsistent with the saved raw answers.
