# SAP Pull for Sales and Purchase Journals (SJ, PJ) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let operators pull SAP Business One AR/AP invoices for one month and one SAP branch, and turn them into SJ/PJ DAT files through the existing `buildDat`, with review, approved tax-code/branch mappings and reconciliation.

**Architecture:** A new `api/v2/journals` controller in `SAPB1-EIS-API` lists invoices (no withholding filter), SAP branches and VAT groups. The converter's `server/sap-connector.ts` gains `pullJournal`, `/api/connectors/sap/pull` dispatches by report type, and a new `shared/sap-journals.ts` adapter maps one invoice to one SJ/PJ row using an approved per-company profile. The client reuses the SAP pull mode, adding a branch picker for SJ/PJ.

**Tech Stack:** C# / ASP.NET Core / xUnit (`BIR EIS API INTEGRATION`); TypeScript on Node ≥ 24.2 with `node:test`, esbuild, `tsc` (`DatFile Project`).

**Spec:** `docs/superpowers/specs/2026-12-02-sap-sj-pj-pull-design.md`

## Global Constraints

- Repos: `c:\Users\MSSC\OneDrive - mseedsystems.com\Documents\GitHub\BIR EIS API INTEGRATION` (Tasks 1–3) and `…\GitHub\DatFile Project` (Tasks 4–9).
- EIS repo: work on the current `feature/withholding-tax-pull` branch, which has uncommitted withholding work this builds on. **Do not commit in the EIS repo**; leave changes uncommitted and report the file list. (User has not authorised commits there.)
- DatFile repo: branch `feature/sap-sj-pj-pull`. Commit only files listed in the task (`git commit -- <paths>`); the working tree has many unrelated uncommitted and staged changes (staged deletions of `shared/source-adapters.ts` and `test/source-adapters.test.ts` must not be committed).
- No taxpayer data (TINs, names, amounts) in logs or audit details.
- Nothing defaulted or inferred: VAT bucket only from the profile's approved `taxCodes`; branch code only from the profile's approved `branches`.
- Both profiles ship `status: "pending-approval"`, empty `taxCodes`, `companyDB: ""`, `branches: {}`; tests use approved copies.
- Range limits mirror withholding: max 92 days, max 10,000 scanned documents (422 over cap), `$orderby=DocEntry`, follow Service Layer paging.
- Amounts are local-currency Service Layer fields (`DocTotal`, `VatSum`, `LineTotal`, `TaxTotal`, `TotalDiscount`, …), never `FC`/`SC` variants.
- `npm run typecheck` and `npm test` pass; existing golden DATs (`test/golden`) unchanged. EIS: `dotnet test` passes.

## Review Focus

1. **Invoice with freight, rounding and a header discount together** — must reconcile to `DocTotal + WTAmount` and bucket freight by its own `VatGroup`. Test in Task 5 (`freight, rounding and discount reconcile`).
2. **Pulled invoice from another SAP branch** (service filter bypassed or "single-branch" company with a branched invoice) — must block with the document named. Test in Task 5 (`invoice from another branch blocks`).
3. **Agent branch code in step 3 differs from the mapped BIR branch code** — no file offered. Test in Task 6 (`agent branch mismatch fails reconciliation`).
4. **Pull from a different `companyDB` than the profile's** — refused before mapping. Test in Task 5 (`companyDB mismatch refuses the pull`).
5. **Excluding every flagged invoice** (cancelled + cancellation pair) — the remaining invoices convert and reconcile; excluding all yields a clear error. Test in Task 5 (`excluding cancelled pair leaves clean pull`).

---

### Task 1: Journal response models and factory (EIS)

**Files:**
- Create: `SAPB1-EIS-API/Models/JournalResponses.cs`
- Modify: `SAPB1-EIS-API/Models/WithholdingTaxResponses.cs` (make the private JSON helpers `Integer`/`Text`/`Number` and the source-identity/hash construction reusable, e.g. `internal static`; withholding behaviour unchanged)
- Test: `SAPB1-EIS-API.Tests/Models/JournalResponsesTests.cs`

**Interfaces:**
- Produces:
  - `record JournalSource(string Key, string EntitySet, string ObjectType, string Direction)` with `All` = `("sales-invoices","Invoices","Invoice","sales")`, `("purchase-invoices","PurchaseInvoices","PurchaseInvoice","purchase")` and `static JournalSource? Find(string? key)`.
  - `record JournalDocumentListResponse(...)` — same properties/JSON names as `WithholdingTaxDocumentListResponse`, plus `"branch": int?`, with `IReadOnlyList<JournalDocument> Documents`.
  - `record JournalDocument(SapSourceIdentity SourceIdentity, string SourceHash, JournalDocumentSnapshot Document)`.
  - `record JournalDocumentSnapshot` with JSON names exactly: `DocNum, Series, DocDate, TaxDate, CardCode, CardName, FederalTaxID, NumAtCard, Address, Comments, BPL_IDAssignedToInvoice, DocCurrency, DocRate, Cancelled, CancelStatus, DocumentStatus, DocTotal, VatSum, TotalDiscount, DiscountPercent, WTAmount, RoundingDiffAmount, DownPaymentAmount, DownPaymentAmountVat` (decimals nullable), `DocumentLines: IReadOnlyList<JournalLine>`, `DocumentAdditionalExpenses: IReadOnlyList<JournalExpenseLine>`.
  - `record JournalLine(int? LineNum, string? ItemCode, string? ItemDescription, string? VatGroup, decimal? LineTotal, decimal? TaxTotal)`.
  - `record JournalExpenseLine(int? ExpenseCode, string? VatGroup, decimal? LineTotal, decimal? TaxSum)`.
  - `record JournalBranch(int? BPLID, string? BPLName, string? FederalTaxID, string? Disabled)`; `JournalBranchListResponse(schemaVersion, companyDB, extractedAtUtc, branches)`.
  - `record JournalTaxCode(string? Code, string? Name, string? Category, string? Inactive, decimal? Rate)`; `JournalTaxCodeListResponse(schemaVersion, companyDB, extractedAtUtc, codes)`.
  - `static class JournalResponseFactory` with `CreateDocument(JsonElement source, string companyDb, string objectType)`, `CreateBranch(JsonElement)`, `CreateTaxCode(JsonElement)`. `Rate` = `Rate` of the `VatGroups_Lines` entry with the latest `Effectivefrom` (null when none).

- [ ] **Step 1: Write failing tests** — `CreateDocument_MapsHeaderLinesAndFreight` (a JSON invoice with 2 lines and 1 freight line maps every field above; `SourceHash` equals the withholding factory's hash for the same raw entity), `CreateDocument_RejectsMissingDocEntry` (throws `HttpRequestException`), `CreateDocument_MissingCollectionsBecomeEmpty`, `CreateTaxCode_UsesLatestEffectiveRate` (lines effective 2020-01-01 rate 10 and 2024-01-01 rate 12 → 12).
- [ ] **Step 2: Run** `dotnet test --filter JournalResponsesTests` — expected FAIL (types missing).
- [ ] **Step 3: Implement** the records and factory in `JournalResponses.cs`.
- [ ] **Step 4: Run** `dotnet test` — expected all PASS, including existing `WithholdingTax*` tests.
- [ ] **Step 5: Do not commit** (EIS repo); note files changed.

### Task 2: `GET api/v2/journals/documents` (EIS)

**Files:**
- Create: `SAPB1-EIS-API/Controllers/JournalController.cs`
- Test: `SAPB1-EIS-API.Tests/Controllers/JournalControllerTests.cs` (copy the `CreateController`/`StubHttpMessageHandler` pattern from `WithholdingTaxControllerTests`)

**Interfaces:**
- Consumes: Task 1 types; `SapServiceLayer.ListAsync(entitySet, query, max, ct)`.
- Produces: `[Route("api/v2/journals")]`, `[Authorize(Policy = ApiAuthorization.DocumentReadPolicy)]`, `ListDocuments(string? source, string? from, string? to, int? branch, CancellationToken)`; constants `MaxRangeDays = 92`, `MaxScannedDocuments = 10000`.

- [ ] **Step 1: Write failing tests:**
  - `ListDocuments_ReturnsEveryInvoiceAcrossPages` — two pages; documents with and without withholding lines are all returned; `documentCount == scannedCount == 3`.
  - `ListDocuments_AddsBranchFilter` — `branch=2` → the request's decoded `$filter` contains `BPL_IDAssignedToInvoice eq 2`; without `branch` it does not.
  - `ListDocuments_RejectsCreditMemoSources` — `source=sales-credit-memos` → 400.
  - `ListDocuments_RejectsBadRangeAndBranch` — bad dates, `to < from`, 93-day range, `branch=0` → 400 each.
  - `ListDocuments_OverCapReturns422` — mirror the withholding cap test.
- [ ] **Step 2: Run** `dotnet test --filter JournalControllerTests` — FAIL.
- [ ] **Step 3: Implement** `ListDocuments`, following `WithholdingTaxController.ListDocuments` without the `WithholdingTaxLines.Count > 0` filter; response `branch` echoes the parameter.
- [ ] **Step 4: Run** `dotnet test` — PASS.
- [ ] **Step 5: Do not commit.**

### Task 3: `GET api/v2/journals/branches` and `tax-codes` (EIS)

**Files:**
- Modify: `SAPB1-EIS-API/Controllers/JournalController.cs`
- Modify: `SAPB1-EIS-API/SAPB1-EIS-API.http` (add the three journal requests)
- Test: `SAPB1-EIS-API.Tests/Controllers/JournalControllerTests.cs`

**Interfaces:**
- Produces: `ListBranches(ct)` → `JournalBranchListResponse` from `BusinessPlaces` (`$orderby=BPLID`, max 500); `ListTaxCodes(ct)` → `JournalTaxCodeListResponse` from `VatGroups` (`$orderby=Code`, max 2000).

- [ ] **Step 1: Write failing tests** `ListBranches_MapsBusinessPlaces`, `ListTaxCodes_MapsVatGroupsWithCurrentRate`, and `JournalEndpoints_RequireDocumentsReadScope` (add to `Integration/ApiSecurityIntegrationTests.cs` alongside the withholding scope test: no token → 401, wrong scope → 403, for all three routes).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** both actions.
- [ ] **Step 4: Run** `dotnet test` — PASS.
- [ ] **Step 5: Do not commit.** Report the full EIS file list to the user.

### Task 4: Journal pull plan and profiles (converter)

**Files:**
- Create: `shared/sap-journals.ts`
- Test: `test/sap-journals.test.ts`

**Interfaces:**
- Produces (exported from `shared/sap-journals.ts`):
  ```ts
  type VatBucket = "vatable" | "exempt" | "zero-rated";
  type JournalMappingProfile = { id: string; reportType: "SJ" | "PJ"; status: string; reason: string;
    companyDB: string; taxCodes: Record<string, VatBucket>; branches: Record<string, string> | "single-branch" };
  const JOURNAL_PULL_REPORTS: Record<"SJ" | "PJ", { direction: "sales" | "purchase"; sources: string[] }>;
  //   SJ → sales / ["sales-invoices"]; PJ → purchase / ["purchase-invoices"]
  const JOURNAL_MAPPING_PROFILES: JournalMappingProfile[]; // ids "SAPB1-JRNL-to-SJ", "SAPB1-JRNL-to-PJ"
  type JournalPullPlanOk = { errors: []; reportType: "SJ" | "PJ"; period: string; direction: string;
    sources: string[]; from: string; to: string; branch: number | null };
  function journalPullPlan(reportType: string | undefined, period: unknown, sapBranch?: unknown): { errors: string[] } | JournalPullPlanOk;
  function isJournalReport(reportType: string | undefined): reportType is "SJ" | "PJ";
  ```
- `reason` text (both profiles): "Confirm the client's approved VAT group list (vatable / exempt / zero-rated), the SAP branch → BIR branch code map, the gross/discount/net derivation (gross = vatable + exempt + zero-rated + VAT; net = gross − discount), the PJ reference (supplier invoice no. NumAtCard), the treatment of cancelled invoices and of down payments, and that local currency is PHP."

- [ ] **Step 1: Write failing tests:** `journal pull plan covers one calendar month` (`("SJ","2026-02",3)` → from `2026-02-01`, to `2026-02-28`, branch `3`, sources `["sales-invoices"]`; `("PJ","2024-02",null)` → to `2024-02-29`, branch `null`); `journal pull plan rejects bad input` (`"GJ"`, `"2026-13"`, branch `0`, `-1`, `"x"`, `1.5` → errors); `shipped profiles are pending approval with empty lists`.
- [ ] **Step 2: Run** `node --test test/sap-journals.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Extract `text`, `pad`, `lastDay`, `toCents`, `formatCents` from `shared/sap-withholding.ts` into `shared/sap-common.ts` and import them in both modules (withholding tests unchanged).
- [ ] **Step 4: Run** `node --test test/sap-journals.test.ts test/sap-withholding.test.ts` and `npm run typecheck` — PASS.
- [ ] **Step 5: Commit**
  ```bash
  git commit -m "feat: SAP journal pull plan and SJ/PJ mapping profiles" -- shared/sap-journals.ts shared/sap-common.ts shared/sap-withholding.ts test/sap-journals.test.ts
  ```
  (`git add` the new files first.)

### Task 5: `toSource` — invoices to SJ/PJ rows (converter)

**Files:**
- Modify: `shared/sap-journals.ts`
- Test: `test/sap-journals.test.ts`

**Interfaces:**
- Consumes: Task 4; `DatConverter.splitTinBranch`.
- Produces:
  ```ts
  type JournalPull = { kind: "journal"; reportType?: string; period?: unknown; branch?: number | null;
    connection?: { name: string; companyDB: string }; listings: JournalListing[]; taxCodes?: JournalTaxCode[] };
  type JournalDocumentSummary = { key: string; label: string; source: string; objectType: string; docEntry: unknown;
    docNum: unknown; docDate: string; cardCode: string; cardName: string; tin: string; net: string;
    sourceHash: string; included: boolean; issues: string[] };
  type JournalTotals = { gross: string; taxBase: string; vatExempt: string; vatZero: string; discount: string; vat: string; net: string };
  type JournalReconciliation = { includedDocuments: number; excludedDocuments: number; detailRows: number; totals: JournalTotals; matches?: boolean };
  type JournalSource = { headers: string[]; rows: string[][]; rowNumbers: number[]; metadata: Record<string, never>;
    errors: string[]; warnings: string[]; notes: string[]; profile: JournalMappingProfile | null;
    documents: JournalDocumentSummary[]; branchCode: string | null; reconciliation: JournalReconciliation | null };
  function toSource(pull: JournalPull | null | undefined, options: { reportType?: string; excluded?: Iterable<string>;
    profiles?: JournalMappingProfile[] }): JournalSource;
  ```
  `documentKey`/`documentLabel` reused from `sap-withholding.ts` (export them if not already). Labels: `Invoice` → "AR Invoice", `PurchaseInvoice` → "AP Invoice".
- Headers (exact; `buildDat` aliases match them): SJ `["Date","Customer TIN","Customer Name","Customer Address","Description","Reference No.","Gross Amount","Vatable Amount","VAT Exempt Amount","Zero Rated Amount","Discount Amount","VAT Amount","Net Amount"]`; PJ the same with `Vendor` for `Customer`. Date written `MM/DD/YYYY`; amounts via `formatCents`.
- Per-document issues (each blocks when included; message prefixed with the label): cancelled (`Cancelled` ≠ `tNO`) or `CancelStatus` = `csCancellation`; `DocDate` outside the plan; `splitTinBranch(FederalTaxID)` null; blank `CardName`; branch mismatch (`BPL_IDAssignedToInvoice` ≠ pull branch, or non-null under `"single-branch"`); line or freight with blank `VatGroup` / `VatGroup` not in `profile.taxCodes` (message includes the SAP name from `taxCodes` when known); missing `LineTotal`; `DownPaymentAmount` ≠ 0 ("has a drawn down payment; down-payment treatment is not confirmed"); consistency: |Σ`LineTotal`(lines+freight) − `TotalDiscount` + `VatSum` + `RoundingDiffAmount` − `DownPaymentAmount` − `DownPaymentAmountVat` − (`DocTotal` + `WTAmount`)| > 1 cent.
- Warning (not blocking): Σ`TaxTotal`+Σ`TaxSum` ≠ `VatSum`.
- Notes (always): one row per invoice; credit memos are not in SJ/PJ (they go to CMJ/DMJ); amounts are SAP local currency (confirm PHP); plus a note per document whose `DocCurrency` differs from the others.
- Pull-level errors: `pull.kind !== "journal"`; report mismatch; missing/unexpected source; listing range ≠ plan; no profile; profile not approved (message names profile id and `reason`); `pull.connection.companyDB` ≠ `profile.companyDB`; pull branch not in `profile.branches` (unless `"single-branch"` and branch null); no documents; all excluded. `branchCode` = mapped BIR code (or `null` for single-branch).
- Row: `taxBase`/`vatExempt`/`vatZero` = Σ`LineTotal` of lines+freight per bucket; `discount` = `TotalDiscount`; `vat` = `VatSum`; `gross` = taxBase+vatExempt+vatZero+vat; `net` = gross − discount; reference SJ `DocNum`, PJ `NumAtCard` or `DocNum` when blank; description `Comments`; address `Address`.

- [ ] **Step 1: Write failing tests** (fictitious data; an approved profile `{companyDB:"TESTDB", taxCodes:{OVAT:"vatable",OVATE:"exempt",OVATZ:"zero-rated",IVAT:"vatable"}, branches:{"1":"0000","2":"0001"}}`):
  - `maps one invoice to one SJ row` — lines OVAT 1000 / OVATE 200 / OVATZ 300, VatSum 120, DocDate 2026-01-15 → row `["01/15/2026","123456789","Customer One",…,"1620.00","1000.00","200.00","300.00","0.00","120.00","1620.00"]`.
  - `PJ reference uses NumAtCard, else DocNum`.
  - `freight, rounding and discount reconcile` — freight 100 on IVAT, discount 50, rounding −0.01; taxBase includes freight; no issue.
  - `inconsistent DocTotal blocks the document`.
  - `unknown or blank VatGroup blocks and names the code`.
  - `invoice from another branch blocks`; `single-branch profile blocks a branched invoice`.
  - `companyDB mismatch refuses the pull`; `unmapped pull branch is refused`; `pending profile blocks conversion but still lists documents`.
  - `cancelled and cancellation documents are flagged`; `excluding cancelled pair leaves clean pull`; `excluding everything is an error`.
  - `drawn down payment blocks`; `bad TIN is a document issue, missing branch suffix accepted`.
  - `toSource rows build a valid SJ DAT` — `buildDat({headers,rows,rowNumbers,reportType:"SJ",period:"2026-01",agent})` has no errors, one `D,DSJ,01/15/2026,123456789,…` line and `CSJ` totals equal to the row.
- [ ] **Step 2: Run** `node --test test/sap-journals.test.ts` — FAIL.
- [ ] **Step 3: Implement** `toSource`.
- [ ] **Step 4: Run** `node --test test/sap-journals.test.ts` and `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: map SAP invoices to SJ/PJ rows with approved VAT and branch mappings" -- shared/sap-journals.ts shared/sap-withholding.ts test/sap-journals.test.ts`

### Task 6: Journal reconciliation and DAT totals (converter)

**Files:**
- Modify: `shared/types.ts` (`BuildDatResult`: add optional `totalGross`, `totalTaxBase`, `totalVatExempt`, `totalVatZero`)
- Modify: `shared/converter.ts` (`buildLedgerDat` return adds those four from its existing accumulators)
- Modify: `shared/sap-journals.ts`
- Test: `test/sap-journals.test.ts`, `test/converter.test.ts`

**Interfaces:**
- Produces: `function reconcileDat(adapted: Pick<JournalSource,"rows"|"reconciliation"|"branchCode"> | null | undefined, datResult: Pick<BuildDatResult,"errors"|"detailCount"|"totalGross"|"totalTaxBase"|"totalVatExempt"|"totalVatZero"|"totalDiscount"|"totalVat"|"totalNet"> | null | undefined, agentBranch: string): string[]`. Checks detail count, all seven totals, and `agentBranch === branchCode` (skipped when `branchCode` is null), each mismatch a message naming both values.

- [ ] **Step 1: Write failing tests:** in `converter.test.ts`, `SJ/PJ buildDat exposes gross, vatable, exempt and zero-rated totals`; in `sap-journals.test.ts`, `reconciles a clean SJ pull`, `detail count or total mismatch is reported`, `agent branch mismatch fails reconciliation` (`branchCode "0001"`, agent `"0000"`).
- [ ] **Step 2: Run** `node --test test/sap-journals.test.ts test/converter.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` (includes golden) and `npm run typecheck` — PASS, golden unchanged.
- [ ] **Step 5: Commit** `git commit -m "feat: reconcile SAP journal pulls against SJ/PJ DAT totals and branch" -- shared/types.ts shared/converter.ts shared/sap-journals.ts test/sap-journals.test.ts test/converter.test.ts`

### Task 7: Connector and server routes (converter)

**Files:**
- Modify: `server/sap-connector.ts`, `server/server.ts`
- Test: `test/sap-connector.test.ts`

**Interfaces:**
- Consumes: `journalPullPlan`, `isJournalReport` (Task 4).
- Produces on the connector: `listJournalDocuments(source, from, to, branch: number | null)` → `GET api/v2/journals/documents?source&from&to[&branch]`; `listJournalBranches()` → `api/v2/journals/branches`; `listJournalTaxCodes()` → `api/v2/journals/tax-codes`; `pullJournal({ reportType, period, sapBranch })` → `{ kind: "journal", connection: { name, companyDB }, reportType, period, branch, from, to, pulledAtUtc, taxCodes, listings }` (shape-checked, all-or-nothing like `pullWithholding`). `pullWithholding` result gains `kind: "withholding"`.
- Server: `POST /api/connectors/sap/pull` reads optional `sapBranch` (integer or null) and calls `pullJournal` when `isJournalReport(reportType)`, else `pullWithholding`; audit `details` adds `; sapBranch=<id|none>` for journal pulls. New `GET /api/connectors/sap/branches` (`requireAuth(["admin","standard"])`) returns `{ branches }` or the connector error status/message.

- [ ] **Step 1: Write failing tests:** `journal pull requests the month, branch and tax codes` (stub fetch records URLs: `source=sales-invoices&from=2026-01-01&to=2026-01-31&branch=2`, plus `journals/tax-codes`); `journal pull rejects a malformed listing`; `server routes SJ pulls to the journal connector and lists branches for signed-in users only` (extend the existing server-route test: unauthenticated `/api/connectors/sap/branches` → 401; audit details contain no TIN/name).
- [ ] **Step 2: Run** `node --test test/sap-connector.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: SAP connector journal pull and branch listing routes" -- server/sap-connector.ts server/server.ts test/sap-connector.test.ts`

### Task 8: Client — branch picker, adapter dispatch, review list

**Files:**
- Modify: `client/app.ts`, `index.html` (pull panel), `styles.css` only if needed
- Test: `test/client-selectors.test.ts` (new `#sap-pull-branch` selector), `test/app-source.test.ts` if it pins pull-panel markup

**Interfaces:**
- Consumes: `isJournalReport`, `journalPullPlan`, `toSource`, `reconcileDat` from `shared/sap-journals.ts`; Task 7 routes.
- Behaviour:
  - Supported SAP reports = `PULL_REPORTS` keys ∪ `JOURNAL_PULL_REPORTS` keys (status text lists both).
  - `index.html`: in `.sap-pull-controls`, add `<label for="sap-pull-branch">SAP branch</label><select id="sap-pull-branch">`, hidden unless the report is SJ/PJ. Options loaded once from `/api/connectors/sap/branches` when SAP status is configured: `"<BPLName> (<BPLID>)"`, value = BPLID; plus `"No branches (single-branch company)"` with value `""`. Disabled SAP branches (`Disabled` = `tYES`) not listed.
  - `pullFromSap` sends `sapBranch` (number or null) for SJ/PJ and uses `journalPullPlan` for them; status text reads "… · N invoice(s)" for journals.
  - `getWorksheetSource` and both reconcile call sites branch on `sapPull.kind`: journal → `DatSapJournals.toSource` / `DatSapJournals.reconcileDat(adapted, result, agentBranchValue)`.
  - `renderSapDocuments` last amount column: header "Net" and `item.net` for journal pulls, "Withheld" / `item.withheld` otherwise.

- [ ] **Step 1: Write failing selector test** for `#sap-pull-branch` (follow the existing selector-scan test pattern).
- [ ] **Step 2: Run** `node --test test/client-selectors.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — PASS. Then `npm run start:dev`, open the app, choose SJ → SAP pull mode, confirm the branch picker shows, the pull button stays disabled without a period, and withholding reports hide the picker. (Without a reachable EIS API, confirm the "not configured" status renders and nothing breaks.)
- [ ] **Step 5: Commit** `git commit -m "feat: SAP pull mode for Sales and Purchase Journals in the converter UI" -- client/app.ts index.html test/client-selectors.test.ts` (+ `styles.css`/`test/app-source.test.ts` if touched)

### Task 9: Docs and end-to-end verification

**Files:**
- Modify: `README.md` (SAP pull section: SJ/PJ, branch picker, profiles pending approval), `Milestones.md` (7.3: tick converter-side SJ/PJ journal pull; keep "Document and journal feeds…" open for other books; add approval items: SJ/PJ tax-code list, branch map, derivations, down payments)

- [ ] **Step 1: Write the docs changes.**
- [ ] **Step 2: Generate a sample DAT** from the Task 5 fixture with an approved profile: a throwaway script in the scratchpad that runs `toSource` → `buildDat` → `reconcileDat` for SJ and PJ and writes the DAT to the scratchpad. Inspect: header `H,HSJ,…`, one `D,DSJ` per included invoice, `C,CSJ` totals = Σ rows, CRLF line endings, no blank lines; reconcile returns `[]`.
- [ ] **Step 3: Run** `npm run typecheck`, `npm test`, and in the EIS repo `dotnet test` — all PASS.
- [ ] **Step 4: Commit** `git commit -m "docs: SAP SJ/PJ journal pull" -- README.md Milestones.md`
- [ ] **Step 5: Completion report** per AGENTS.md §11, classified PARTIAL PASS at best: profiles are pending approval, no live/UAT SAP or BIR validator check, EIS changes uncommitted.
