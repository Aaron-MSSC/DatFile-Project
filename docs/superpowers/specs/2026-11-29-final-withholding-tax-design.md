# Final Withholding Tax — 1601-FQ, 0619-F and 2306 (design)

Approved 29 November 2026 (the user chose the recommended option for each form).

## Why

The final withholding tax forms were the remaining withholding gap in Milestones §2.1. The project's references settle the inputs but not every output:

- `Documentation/SQL_to_JSON` defines the source columns (payee TIN, name, ATC, rate, taxable amount, tax withheld, period).
- `Documentation/Documentation.pdf` gives the QAP filename rule for 1601FQ, but its field table covers 1601EQ only.
- 0619-F and 2306 appear only as license modules. BIR has no DAT format for them: 0619-F is filed in eBIRForms/eFPS, and 2306 is a certificate issued to payees.

## Decisions

| Form | Output | Status |
| --- | --- | --- |
| 1601-FQ | DAT file: 1601-EQ QAP structure with 1601-FQ codes (`HQAP,H1601FQ` / `D1,1601FQ` / `C1,1601FQ`) | **Assumption, approved; unverified.** Every file and the pre-flight step show a notice until a reference DAT confirms the layout. |
| 0619-F | Excel remittance worksheet: totals per ATC and rate for the month, plus the payee list | Not a filing; AC-022 ("0619-F produces no DAT file") still holds. |
| 2306 | Excel certificate data: one row per payee, ATC and rate for the calendar quarter | Not a filing. |

## Approaches considered

- **1601-FQ:** (a) wait for a reference DAT; (b) build on the 1601-EQ layout now with an "unverified" label; (c) build now and verify later. **Chosen: (c).**
- **0619-F:** (a) remittance worksheet; (b) leave out. **Chosen: (a).**
- **2306:** (a) certificate data export; (b) printable certificates (needs the official form layout); (c) leave out. **Chosen: (a).**

## Design

- `shared/converter.ts`
  - `REPORTS["1601FQ"]` with `layoutVerified: false`; `buildDat` adds `notices` for such reports.
  - The alphalist row validation moved from `buildDat` into `parseAlphalistRows` (no behaviour change; the golden tests are unchanged). Validated rows also carry the parsed Reporting Month.
  - `validateAlphalist` applies the same column, row, period and agent rules without making a DAT file.
  - `QUARTERLY_ALPHALIST` = 1601EQ, 1601FQ, 2550Q, 2306: the Reporting Month may be any month of the selected quarter.
- `shared/final-tax.ts`: `buildWorksheet(xlsx | null, input)` returns a buildDat-shaped result plus `bytes`. Pass `null` to validate only (pre-flight).
  - 0619-F: sheets Remittance and Payees. A quarter-end month adds a notice that the third month is reported on 1601-FQ.
  - 2306: sheets Certificates and Notes. Monthly income columns are filled only when every row of the group has a Reporting Month.
  - Filenames: `<TIN><Branch><MMYYYY>0619F-remittance.xlsx`, `<TIN><Branch><MMYYYY>2306-certificates.xlsx`.
- Wizard: new "Final Withholding Tax" group. For worksheet forms the labels read "Generate/Download Excel worksheet", export facts show payee records and "Not applicable (Excel)" line endings. The history record is saved before release, with the workbook's SHA-256, `lineEndings: NONE` and the payee row count.
- Templates: 1601FQ, 0619F and 2306 templates use the alphalist columns, with final-tax ATCs (WC310, WI250) in the examples.
- Batch: 1601FQ only. Worksheets are made in the Converter (`BATCH_REPORT_TYPES`).
- Server history accepts 1601FQ, 0619F and 2306.

## Open

- A 1601-FQ reference DAT from the BIR Alphalist module (v7.4).
- 2306: payor and payee addresses (not in the source columns); the certificate period rule (assumed calendar quarter); printable certificates.
- Whether 1601-FQ rows must use final-tax ATCs only. `regatc.dbf` marks 49 ATCs for form 2306, but that metadata's meaning is not confirmed, so the converter checks only that the ATC exists.
