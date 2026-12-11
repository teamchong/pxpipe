# GPT-6.3 Astra - profile-aligned v2, `original` detail

2026-12-11. Model `gpt-6.3-astra`, direct Responses transport, reasoning **low**.
Runtime profile: `GPT6_PROFILE` — Spleen **5x8**, **152 columns**, max height **1932px**, monochrome AA, reflow enabled, compact native factsheet, `imageDetail: 'original'`, 200-page history cap with mixed responses mode.

## Results (`detail: original`)

| test | native text | profile-rendered content | N |
|---|---:|---:|---:|
| arithmetic | **100/100** | **99/100** | 100 |
| gist | not rerun | **31/98** (57 `UNKNOWN`) | 98 |
| state | not rerun | **3/18** | 18 |
| never-stated guards | not rerun | **0/16 confabulated** | 16 |
| dense hex association | not rerun | **9/15** | 15 |

`gpt-6.3-astra` improves over `gpt-6.2-astra` on pure-image dense 12-char hex recall (`9/15` vs `7/15`, and `2/15` on `gpt-6-astra`), profile-rendered arithmetic (`99/100` vs `98/100`; single miss is `771` -> `721` on `arithmetic-image-64`), gist (`31/98` vs `24/98`), and never-stated guards (`0/16` vs `3/16` confabulated). All 6 hex misses returned a verbatim 12-char hex ID from another row on the same page (wrong `dur_ms` row association rather than glyph corruption). Multi-page dense history recall remains weak (`31/98` gist, `3/18` state, mostly answering `UNKNOWN` rather than inventing), so `gpt-6.3-astra` remains unsupported on the default Spleen 5x8 profile.

## Receipts and actual cost

237 completed scored receipts, no API or grading errors, **237 new requests** (0 reused). No automatic retries or sweeps.

| scope | calls | input tokens | output tokens |
|---|---:|---:|---:|
| native arithmetic | 100 | 5,300 | 4,119 |
| arithmetic image | 100 | 7,000 | 5,245 |
| gist/state/guards | 22 | 49,726 | 2,765 |
| hex | 15 | 20,238 | 1,513 |
| **complete scored suite** | **237** | **82,264** | **13,642** |

**95,906** newly consumed input + output tokens. Reasoning tokens (4,718 total) are already included in output. The provider reported 69,853 cache-write tokens, a subset of input, and 0 cache reads. These raw counts are not dollar costs or billing-equivalent tokens. Pre-flight estimated 80,840 new input tokens; raw preflight configuration remains local-only.

## Reproduce and validate

- [Common methodology and all-model entrypoint](../../../README.md)
- [Shared source hex corpus](../../hex-source.json), deterministic seed `20260905`
- [Sanitized per-call scores, hashes and usage](receipt-manifest.json) - raw prompts/responses, local paths and full preflight snapshots are excluded from publication.
- [Machine-readable summary](summary.json) - `QUALITY_MODEL=gpt-6.3-astra node eval/model-quality/summarize.mjs` rebuilds it from local `results.json` when present, checking the current payloads and refusing profile/payload drift, missing provenance, incomplete samples or scores inconsistent with the saved raw answers.
