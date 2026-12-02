# SAP Business One Pull for the Sales and Purchase Journals (SJ, PJ)

Date: 2 December 2026
Status: Draft for approval
Related: Milestones 7.3 ("Document and journal feeds for Books of Accounts and SLSP"), `shared/sap-withholding.ts`, `server/sap-connector.ts`

## 1. Intent

Operators can already pull SAP Business One withholding-tax documents for 1601-EQ, 2550M and 2550Q instead of uploading Excel. This extends the same operator-initiated pull to the Books of Accounts, starting with the **Sales Journal (SJ)** and **Purchase Journal (PJ)**. The remaining books (AT, CRB, DJ, CMJ, DMJ, GJ, GL, IJ) are later, separate pieces of work; this design should make CMJ/DMJ a small follow-on (credit-memo sources on the same endpoint).

## 2. Goals, non-goals, anti-goals

**Goals**
- Pull every AR invoice (SJ) or AP invoice (PJ) dated in one reporting month from SAP through the BIR API Integration service (`SAPB1-EIS-API`).
- Map each invoice to one SJ/PJ detail row and generate the DAT through the existing `buildDat` (no change to the DAT layout or its validation).
- Split amounts into vatable / VAT-exempt / zero-rated using an **approved, per-company list of SAP tax codes**. A code not on the list blocks conversion and names the invoice and line.
- Same safeguards as the withholding pull: document review with exclusion, pending-approval mapping profile, source-to-DAT reconciliation before download, `SAP_PULL` audit record with no taxpayer data.

**Non-goals**
- Other books (CMJ, DMJ, CRB, DJ, GJ, GL, IJ, AT).
- Credit memos in SJ/PJ. They belong to CMJ/DMJ.
- Any change to the SJ/PJ DAT layout, the Excel path, or the withholding pull's behaviour.
- Scheduled or automatic pulls (decision in Milestones 7.3: manual, operator-initiated only).

**Anti-goals** (a failure even if it runs)
- Inventing a VAT classification: inferring vatable/exempt/zero-rated from a rate or a code's name.
- Silently dropping an invoice (cancelled, no TIN, unknown tax code, out of period). Every such invoice appears in the review list with its issue and blocks conversion until fixed in SAP or excluded by the operator.
- Writing a DAT whose totals do not reconcile with the pulled SAP documents.
- Taxpayer data (TINs, names, amounts) in logs or audit records.

## 3. Constraints

- AGENTS.md §4: no invented mappings. The mapping profiles start as `pending-approval`; conversion is refused until approved. Preview and document review still work.
- The converter never calls SAP directly; it calls `SAPB1-EIS-API` with a `documents.read` client-credentials token over HTTPS (`server/sap-connector.ts`).
- SJ/PJ periods are monthly (`parsePeriod`, `YYYY-MM`). Calendar months.
- `npm run typecheck` and the test suite must pass; existing golden DAT outputs must not change.
- The `BIR EIS API INTEGRATION` repo is on `feature/withholding-tax-pull` with uncommitted withholding work that this builds on (`SapServiceLayer.ListAsync`, paging, cap). The new endpoint goes on that branch or a branch made from it; do not commit there without asking.
- The `DatFile Project` repo is currently on `main` with many unrelated uncommitted changes. Converter work goes on a new feature branch (`feature/sap-sj-pj-pull`); commit only files belonging to this work.

## 4. Approaches considered

1. **New journal listing endpoint in `SAPB1-EIS-API` (chosen).** `GET /api/v2/journals/documents` and `GET /api/v2/journals/tax-codes`, with a converter adapter `shared/sap-journals.ts`. Most new code, but each contract stays single-purpose and the service controls exactly which SAP fields leave SAP. Extends to CMJ/DMJ by adding sources.
2. **Widen `/api/v2/withholding-tax/documents`** with an `includeAll` flag and extra fields. Less C# code, but mixes two contracts and weakens the withholding listing's "only documents with withholding" guarantee.
3. **Generic Service Layer pass-through** with caller-chosen `$select`. Fastest for more books later, but SAP field names leak into the converter and the service no longer limits what taxpayer data leaves SAP.

Chosen by the user: **1**. VAT classification: **approved tax-code list per company** (chosen over inferring from rates, which cannot tell exempt from zero-rated).

## 5. Design

### 5.1 Integration service (`SAPB1-EIS-API`)

New `JournalController` at `api/v2/journals`, same auth policy (`documents.read`) and problem-details errors as `WithholdingTaxController`.

**`GET api/v2/journals/documents?source=…&from=yyyy-MM-dd&to=yyyy-MM-dd`**
- `source` ∈ `sales-invoices` (`Invoices`, objectType `Invoice`), `purchase-invoices` (`PurchaseInvoices`, objectType `PurchaseInvoice`). Reserve `sales-credit-memos` / `purchase-credit-memos` for CMJ/DMJ later; reject them now with 400.
- Same validation, 92-day maximum range, `DocDate` filter, `$orderby=DocEntry`, Service Layer paging and all-or-nothing 10,000-document cap (422 over the cap) as the withholding listing. **No** withholding filter: every document in range is returned, including cancelled ones and their cancellation documents.
- Response mirrors `WithholdingTaxDocumentListResponse` (`schemaVersion`, `companyDB`, `source`, `objectType`, `direction`, `from`, `to`, `extractedAtUtc`, `scannedCount`, `documentCount`, `documents[]`), each document `{ sourceIdentity, sourceHash, document }`.
- `document` snapshot, Service Layer names kept:
  - Header: `DocNum`, `Series`, `DocDate`, `TaxDate`, `CardCode`, `CardName`, `FederalTaxID`, `NumAtCard`, `Address`, `Comments`, `BPL_IDAssignedToInvoice`, `DocCurrency`, `DocRate`, `Cancelled`, `CancelStatus`, `DocumentStatus`, `DocTotal`, `VatSum`, `TotalDiscount`, `DiscountPercent`, `WTAmount`, `RoundingDiffAmount`, `DownPaymentAmount`, `DownPaymentAmountVat` (or the equivalent drawn-down-payment VAT field in the client's SAP version).
  - `DocumentLines[]`: `LineNum`, `ItemCode`, `ItemDescription`, `VatGroup`, `LineTotal`, `TaxTotal`.
  - `DocumentAdditionalExpenses[]` (freight): `ExpenseCode`, `VatGroup`, `LineTotal`, `TaxSum`.
  - Amounts are local-currency Service Layer fields (not the `FC`/`SC` variants).
- `sourceHash` computed exactly as the withholding listing does (over the raw SAP entity).

- Optional `branch` query parameter (SAP `BPLId`, integer). When given, the Service Layer filter adds `BPL_IDAssignedToInvoice eq <branch>`. When omitted, no branch filter is applied (only valid for companies without multiple branches; see 5.3).

**`GET api/v2/journals/branches`**
- Lists SAP branches (`BusinessPlaces` entity): `BPLID`, `BPLName`, `FederalTaxID`, `Disabled`. Used for the operator's branch picker and to check the branch exists.

**`GET api/v2/journals/tax-codes`**
- Lists SAP VAT groups (`VatGroups` entity): `Code`, `Name`, `Category` (input/output), `Inactive`, and the current rate. Used only to show operators each code's SAP name and to flag codes missing from the approved list; the classification itself never comes from SAP.

Tests: controller tests modelled on `WithholdingTaxControllerTests` (validation, range, cap, paging, snapshot shape, no withholding filter), using test doubles only. No mock SAP mode is added to production code.

### 5.2 Converter server (`server/sap-connector.ts`, `server/server.ts`)

- Connector gains `listJournalDocuments(source, from, to)`, `listTaxCodes()` and `pullJournal({ reportType, period })`, built like `pullWithholding`: plan from the shared module, fetch all sources and the tax-code list in parallel, shape-check each listing, reject the whole pull on any failure.
- `POST /api/connectors/sap/pull` dispatches on `reportType`: withholding reports → `pullWithholding`, `SJ`/`PJ` → `pullJournal`. For SJ/PJ the body also carries `sapBranch` (the SAP `BPLId`, or absent for a company without branches). Auth, audit (`SAP_PULL`, counts only; the audit detail records the SAP branch id, which is not taxpayer data) and error mapping are unchanged.
- New `GET /api/connectors/sap/branches` (signed-in users) proxies `api/v2/journals/branches` for the picker. The response carries a `kind: "withholding" | "journal"` field so the client picks the right adapter.

### 5.3 Converter adapter (`shared/sap-journals.ts`, new)

Exports `JOURNAL_PULL_REPORTS`, `JOURNAL_MAPPING_PROFILES`, `pullPlan`, `toSource`, `reconcileDat`, mirroring `sap-withholding.ts`.

**Pull plan:** `SJ` → `sales-invoices`, `PJ` → `purchase-invoices`, monthly; `from`/`to` = first/last day of the selected month.

**Mapping profiles:** `SAPB1-JRNL-to-SJ` and `SAPB1-JRNL-to-PJ`, status `pending-approval`. Each profile carries the approved tax-code list:

```ts
taxCodes: { [sapVatGroup: string]: "vatable" | "exempt" | "zero-rated" }
```

Empty until a client's list is approved. Each profile also carries an approved branch map,

```ts
branches: { [sapBplId: string]: string /* BIR branch code, e.g. "0000" */ } | "single-branch"
```

**Books are per branch (decided).** One SJ/PJ DAT holds only one SAP branch's invoices. The operator picks the SAP branch at pull time; the adapter refuses to build when the branch is not in the approved map, when any pulled invoice's `BPL_IDAssignedToInvoice` differs from the picked branch, or when the BIR branch code entered in step 3 (`agentBranch`) differs from the mapped code. `"single-branch"` is for companies that do not use SAP branches: no branch filter, and any invoice that does carry a branch blocks. Each profile also records the `companyDB` it was approved for; a pull whose listing reports a different `companyDB` is refused, so one client's code list can never classify another client's VAT. Profiles live in code for now (like the withholding profiles); per-company storage in CoreSeed is Milestone 7.2 and out of scope.

**One invoice → one row** (canonical SJ/PJ field names, so `buildDat` validation applies unchanged):

| SJ/PJ field | Source | Note |
|---|---|---|
| date | `DocDate` | must fall in the month |
| tin | `FederalTaxID` | required; never defaulted. Parsed with `DatConverter.splitTinBranch` like the withholding adapter; the 9-digit TIN is written (the SJ/PJ detail has no branch field). An unparseable TIN is a per-document issue in the review list, not a `buildDat` row error. A missing branch suffix is accepted. |
| name | `CardName` | required; `buildDat` enforces 50 characters |
| address | `Address` | optional |
| description | `Comments` | optional |
| reference | SJ: `DocNum`; PJ: `NumAtCard` (supplier's invoice no.), else `DocNum` | proposed, confirm |
| taxBase / vatExempt / vatZero | sum of `LineTotal` of document lines **and** freight lines per bucket, by their `VatGroup` in the approved list | proposed, confirm |
| discount | `TotalDiscount` | proposed, confirm |
| vat | `VatSum` | |
| grossAmount | taxBase + vatExempt + vatZero + vat | proposed, confirm |
| net | grossAmount − discount | proposed, confirm |

The `LineTotal`/discount/gross/net derivation is a **proposal recorded in the profile's `reason`**. The BIR SJ/PJ layout names the fields but not their computation, so the profile stays `pending-approval` until the accountant confirms it.

**Per-document checks** (each is an issue on that document; an included document with any issue blocks conversion, same as the withholding adapter):
- Cancelled (`Cancelled` ≠ `tNO`) or a cancellation document (`CancelStatus` = `csCancellation`): flagged; exclude both or confirm reporting rules.
- `DocDate` outside the month.
- Missing/invalid TIN; blank `CardName`.
- A line with no `VatGroup`, or a `VatGroup` not in the approved list (message names the code and, from `tax-codes`, its SAP name).
- A line with no `LineTotal`.
- Internal consistency: Σ`LineTotal` (lines + freight) − `TotalDiscount` + `VatSum` + `RoundingDiffAmount` − drawn down payments (net + VAT) must equal `DocTotal` + `WTAmount` within ₱0.01; otherwise the derivation does not describe this document and it blocks. An invoice with a drawn down payment is additionally flagged until the down-payment treatment is confirmed (see §6).
- Σ`TaxTotal` ≠ `VatSum` → warning (SAP amount kept).
- `DocCurrency` ≠ local currency → note that local-currency amounts are used.

**Notes shown to the operator:** amounts are SAP local currency (confirm PHP); credit memos are not in SJ/PJ (they go to CMJ/DMJ); one row per invoice.

### 5.4 Reconciliation

`reconcileDat` checks the DAT against the included documents: detail count = included invoices; and DAT control totals = sums over included invoices for gross, vatable, exempt, zero-rated, discount, VAT and net. `buildLedgerDat` today returns `totalDiscount`, `totalVat` and `totalNet` but not gross/vatable/exempt/zero-rated; add `totalGross`, `totalTaxBase`, `totalVatExempt`, `totalVatZero` to `BuildDatResult` (additive; DAT text unchanged). On any mismatch no file is offered, as today.

### 5.5 Client (`client/app.ts`)

- SAP pull mode becomes available for SJ and PJ (supported list = withholding reports ∪ journal reports). For SJ/PJ the pull panel adds a SAP branch picker (from `/api/connectors/sap/branches`) next to the period.
- `getWorksheetSource` and the reconcile step pick the adapter by the pull's `kind`.
- The document review list reuses the existing rendering; journal documents show date, number, partner, TIN, net amount and issues.

## 6. Decided

- Start with SJ and PJ only.
- Approach 1: new journal endpoints in the integration service plus a new converter adapter.
- VAT split from an approved per-company tax-code list; unknown codes block.
- Books are per branch: one DAT per SAP branch, through an approved SAP branch → BIR branch-code map.
- Down payments: flag only. Down-payment documents (`DownPayments`, `PurchaseDownPayments`) are not pulled; any invoice with a drawn down payment is shown and blocks until the accountant decides the treatment. Including them as SJ/PJ rows later only adds a source.

## 7. Proposed by me (correct if wrong)

- One detail row per invoice, no consolidation.
- Credit memos excluded from SJ/PJ.
- Field derivations in the 5.3 table, including PJ reference = `NumAtCard`.
- Cancelled invoices and cancellation documents are shown and block until excluded.
- Profiles and code lists live in code until CoreSeed storage (7.2), each pinned to one `companyDB`.
- TIN parsed like the withholding adapter; missing branch suffix accepted for SJ/PJ.
- Freight lines classified by their own `VatGroup`; rounding and drawn down payments included in the consistency check.
- Test doubles only; no mock SAP mode in the integration service.
- Branches: `feature/sap-sj-pj-pull` in this repo; the integration-service work on top of `feature/withholding-tax-pull`.

## 8. Needs confirmation before the profiles can be approved (does not block building)

- The client's approved tax-code list (vatable / exempt / zero-rated).
- The client's SAP branch → BIR branch-code map.
- Down-payment treatment in SJ/PJ.
- Gross, discount and net definitions for the BIR SJ/PJ.
- How cancelled invoices are reported.
- Walk-in / cash customers without a TIN in SAP (today they block).
- Local currency is PHP.
- Service Layer field names against the client's SAP version (`VatGroup`, `CancelStatus`, `VatGroups` entity).

## 9. Left to the builder

- Internal structure of `sap-journals.ts` and the C# controller/models, test fixtures, mock SAP data.
- Whether shared helpers (`toCents`, `formatCents`, `text`, date-range planning) are extracted from `sap-withholding.ts` or duplicated, provided withholding behaviour and tests are unchanged.
- Exact UI wording.
