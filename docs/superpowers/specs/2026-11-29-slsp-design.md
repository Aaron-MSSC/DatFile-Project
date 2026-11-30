# SLSP — Summary List of Sales and Purchases (design)

Implemented 29 November 2026 on request ("implement the SLSP BIR Reports").

## Sources

- `Documentation/Documentation.pdf`, pages 9–10: the Sales Transaction and Purchase Transaction field tables, their "Sample Excel File" and their "Sample DAT File" images. AGENTS.md ranks the official specification first; within this document the sample DAT is used where the field table is ambiguous or garbled.
- `Documentation/SQL_to_JSON/PDF_Sales.schema.json` and `PDF_Purchases.schema.json` give the field order (`x-column-order`) and lengths taken from the same tables.

## Layout

| Record | Sales (`SLS`) | Purchases (`SLP`) |
| --- | --- | --- |
| Header | `H,S,"TIN","NAME","LAST","FIRST","MIDDLE","TRADE","ADDR1","ADDR2",exempt,zeroRated,taxBase,outputVat,RDO,MM/DD/YYYY,rate` | `H,P,"TIN",...,"ADDR2",exempt,zeroRated,services,capitalGoods,otherGoods,inputVat,credit,noncredit,RDO,MM/DD/YYYY,rate` |
| Detail | `D,S,"TIN","NAME","LAST","FIRST","MIDDLE","ADDR1","ADDR2",exempt,zeroRated,taxBase,outputVat,agentTIN,MM/DD/YYYY` | `D,P,...,exempt,zeroRated,services,capitalGoods,otherGoods,inputVat,agentTIN,MM/DD/YYYY` |
| Control | none | none |
| Filename | `<TIN>S<MMYYYY>.DAT` | `<TIN>P<MMYYYY>.DAT` |

- Text fields are double-quoted: always in the header (empty values as `""`), and in details only when they have a value (empty values are left bare), as in the samples.
- Header totals are the sums of the detail amounts. Amounts have 2 decimals; negative values are kept.
- Text is cleaned with the converter's `cleanText` (accents and special characters removed), which turns the sample's `KATIÑ\DIG` into `KATINDIG` as the sample DAT shows.

## Decisions and assumptions

| Item | Decision | Basis |
| --- | --- | --- |
| RETRN_PERIOD | Last day of the selected month, `MM/DD/YYYY`, header and details | Sample DAT (`01/31/2024`); the field table says `MM/YYYY` for details, a conflict already noted in the SQL_to_JSON README |
| TAX_RATE | One rate per file, from the `vatRate` column; written `12` when whole | Sample header |
| TOTAL_CREDIT / TOTAL_NONCREDIT | Total input VAT / 0.00 | Sample header; no source column classifies creditability |
| Detail grain | One detail per source row; no consolidation by TIN | Sample has one line per Excel row |
| Branch code | Not part of SLSP; the agent branch is still required by the converter but not written | Field tables have no branch field |
| Line endings | CRLF, like every other converter output | Not visible in the sample image |
| Name rule | Company Name, or Last and First Name | Mandatory-field check (AGENTS.md §3) |
| Arithmetic checks | Optional `totalSales`, `grossTaxable`, `taxableNetofVat`, `totalPurchases` must equal their parts | Sample Excel columns; the sample values satisfy them |

## Code

- `shared/converter.ts`: `SLSP_COLUMNS` (aliases), `SLSP_REPORTS` (definitions), `buildSlspDat`, dispatched from `buildDat`. Column suggestions and missing-column checks use the SLSP aliases.
- `shared/templates.ts`: templates with the sample Excel headings and order.
- Agent `tradeName`, `address1`, `address2` (optional) in the wizard (step 3, shown for SLS/SLP) and on the Batch screen.
- Server history accepts `SLS` and `SLP`. Negative control totals are parsed.
- Tests: `test/slsp.test.ts` (sample reproduction and checks); golden fixtures `SLS` and `SLP`.

## Not included

- The BIR printed reports (Sales/Purchase Transaction, Input/Output VAT Summary in `Mock data`) as a report-layout source mode, and the Sales Report / Purchase Report outputs (Milestones 2.4). They have no DAT layout in the documentation.
