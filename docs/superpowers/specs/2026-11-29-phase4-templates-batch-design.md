# Phase 4 — Downloadable Excel Templates & Batch Conversion (design)

Approved 29 November 2026. Covers the remaining buildable items of Milestones Phase 4.

## Intent

Accounting teams need a correct starting workbook for each supported form, and a way to convert several workbooks or sheets for one return period without running the wizard once per file.

## Decisions (from the conversation)

- A batch has **one reporting period and one withholding agent** for every file in it.
- Templates are **for users**: a ready-to-fill workbook per supported form.

## Approaches considered

| Approach | Trade-off | Picked |
| --- | --- | --- |
| Templates generated in the browser from the converter's own column definitions | Cannot drift from what the converter accepts; testable in Node | **Yes** |
| Static `.xlsx` files committed to the repo | Drift whenever aliases change; binary diffs; untestable | No |
| Batch runs in the browser, reusing `buildDat` | Same path as single conversions; no new taxpayer data on the server | **Yes** |
| Batch runs on the server | New data path for payee data; differs from the wizard | No |

## Templates (`shared/templates.ts`)

- Supported forms only: 1600VT, 1601EQ, 2550M, 2550Q, AT, CRB, DJ, CMJ, DMJ, GJ, GL, IJ, PJ, SJ. **2307 and SLSP are excluded** (no approved mapping; AGENTS.md §4).
- Sheets:
  - **Data** — one header row, headings the converter recognises; required column headings end with an asterisk (`*`). No data rows.
  - **Example** — the same headings with two clearly fictitious rows (builder's call: examples live on their own sheet instead of in Data, so they can never be converted by accident).
  - **Instructions** — per-column rules (required, format, length), date/amount formats, and the TIN/branch rules.
  - **Lists** (hidden) — the ATC codes from the validator reference (`regatc.dbf`), used by the dropdown.
- Excel data validation (injected into the sheet XML, since SheetJS CE does not write it): TIN = 9 characters, branch = 3–4 characters, ATC = dropdown from Lists, Tax Rate = decimal 0–99.99. TIN and branch columns use the Text number format so leading zeros survive.
- Heading text is checked by tests: each heading must resolve to its own field and no other.
- Download: a "Download template" button on wizard step 1 for the selected form (shown once a form with a template is selected), and on the Batch screen.

## Batch conversion (`shared/batch.ts`, `client/batch-client.ts`)

- New sidebar item **Batch Conversion** (hidden for Auditors, who cannot post conversions).
- Settings once: return period, agent TIN / branch / RDO / registered name, and a default form.
- **The form is chosen per row** (amended during implementation): with one agent and one period, a single form per batch would give every sheet the same DAT filename (`<TIN><Branch><MMYYYY><Form>.DAT`) and each conversion would supersede the last. A row's form defaults to the form named on a converter template's Instructions sheet, else a sheet named exactly like a form code (e.g. `SJ`), else the batch default.
- Add one or more `.xlsx` workbooks; every sheet becomes a job row. Template guide sheets (`Example`, `Instructions`, `Lists`) are listed as *Skipped — template guide sheet*, never silently dropped.
- Excel data-only layout only (BIR report layout and SAP pull stay in the wizard).
- "Validate all" runs `buildDat` per job: status **Ready** (would convert), **Errors** (count + list), or **Skipped**. Ambiguous column headings (suggestions) are an error in batch: "convert this sheet in the Converter to confirm the mapping".
- "Convert" per Ready row (and "Convert all ready"): posts the history record (`sourceMode: data-only`, workbook SHA-256, sheet name) **before** releasing that row's DAT download; a failed save blocks that row only. Failed rows are recorded as `FAILED / CONVERSION_ERROR` when converted is attempted.
- The dashboard shows file, sheet, rows (source → DAT detail), status, errors, DAT filename and Doc Control No. Two rows that would produce the same DAT filename are both blocked until one is removed or its form changed.
- A row whose DAT detail count differs from its non-blank source rows is an error (AGENTS.md §6).

## Non-goals

- 2307/SLSP templates; batch for BIR report layout or SAP; zip download of all DATs; per-row periods or agents.

## Left open

- Individual-name split rule and an aligned QAP export (blocked on business input).
