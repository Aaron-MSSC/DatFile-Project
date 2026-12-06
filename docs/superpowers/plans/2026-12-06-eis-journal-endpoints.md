# EIS Journal Endpoints: Finish, Pin and Verify Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the `SAPB1-EIS-API` journal endpoints (`/api/v2/journals/documents|branches|tax-codes`) and the converter's SJ/PJ pull agree on one contract that is pinned by tests on both sides, then verify it against a real SAP Service Layer.

**Architecture:** The C# side already exists (untracked, written 2026-12-02: `JournalController`, `JournalResponses`, their tests, `.http` samples, security tests; `dotnet test` 133/133). What is missing is agreement and proof: the converter reads `taxCodes` while EIS returns `codes`; both sides test only against hand-written doubles; Service Layer field names were never checked against SAP; nothing is committed or documented in the EIS repo. This plan fixes the mismatch, pins the JSON contract with golden files consumed by both repos, documents the endpoints, runs a live checklist, and commits.

**Tech Stack:** C# / .NET 10 / xUnit (`BIR EIS API INTEGRATION`), TypeScript / `node:test` (`DatFile Project`).

**Spec:** `docs/superpowers/specs/2026-12-02-sap-sj-pj-pull-design.md` (§5.1 integration service, §5.2 connector, §8 items to confirm)

## Global Constraints

- Repos: converter = `DatFile Project` (branch `feature/sap-sj-pj-pull`); EIS = `C:\Users\MSSC\OneDrive - mseedsystems.com\Documents\GitHub\BIR EIS API INTEGRATION` (branch `feature/withholding-tax-pull`).
- **Do not commit in the EIS repo without the user's go-ahead** (spec §3). Task 6 is the only commit step there and is gated.
- `npm run typecheck` and `npm test` pass in the converter; `dotnet test SAPB1-EIS-API.Tests/SAPB1-EIS-API.Tests.csproj` passes in EIS. Golden DAT outputs must not change.
- No taxpayer data (TINs, names, amounts of real invoices) in committed fixtures, logs or audit records. Fixtures use fictitious values.
- No mock SAP mode in production code (spec §7). Test doubles only.
- The EIS contract is already pinned by 133 passing C# tests, including `Assert.Equal(["OVAT","NOVAT"], response.Codes...)`, so the **converter** adapts to EIS, not the reverse.

## Review Focus

1. A Service Layer name that does not exist on the client's SAP version (`VatGroups`, `VatGroups_Lines`/`Effectivefrom`, `BusinessPlaces`, `BPL_IDAssignedToInvoice`, `CancelStatus`, `DownPaymentAmountVat`): expected is a clear error or an obviously empty field, never silent zeros. The local Service Layer doc does not cover any of them (grep returns 0), so only Task 5 can settle this.
2. `branch` filter on a company with no SAP branches: SAP may reject the `BPL_IDAssignedToInvoice` filter; expected is a clean problem-details error, not a 500. Task 5.
3. A future-dated VAT rate: `CreateTaxCode` picks the latest `Effectivefrom` even when it is in the future; the rate is display-only, but the test in Task 2 pins the intended behaviour.
4. Contract drift again: a field renamed on one side passes that side's own tests. Task 2 + 3 pin both sides to the same JSON.
5. A month over 10,000 invoices: expected is a 422 with an "Narrow the date range" style message reaching the operator. Already covered by `ListDocuments_OverCapReturns422` (EIS) and the withholding limit test (converter); Task 5 confirms the message end to end.

## File Structure

- `DatFile Project/server/sap-connector.ts` – modify: read `codes` from `/journals/tax-codes`.
- `DatFile Project/test/sap-connector.test.ts` – modify: fake returns the real shape.
- `DatFile Project/test/fixtures/eis-journals/{documents,branches,tax-codes}.json` – create: golden copies of the EIS output.
- `DatFile Project/test/sap-eis-contract.test.ts` – create: feeds the golden files through connector + `toSource`.
- `BIR EIS API INTEGRATION/SAPB1-EIS-API.Tests/Contracts/journals-*.json` – create: the golden files (source of truth).
- `BIR EIS API INTEGRATION/SAPB1-EIS-API.Tests/Controllers/JournalContractTests.cs` – create: serializes real controller output and compares with the golden files.
- `BIR EIS API INTEGRATION/Documentation/SAPB1-EIS-API-Technical-Assessment.md` – modify: endpoint table.

---

### Task 1: Fix the tax-code field mismatch in the converter

**Files:**
- Modify: `server/sap-connector.ts` (type `JournalTaxCodesResponse` line ~42; `pullJournal` lines ~376-399)
- Test: `test/sap-connector.test.ts` (fake at line ~250, assertions at ~283)

**Interfaces:**
- Consumes: EIS `GET /api/v2/journals/tax-codes` → `{ schemaVersion, companyDB, extractedAtUtc, codes: [{ Code, Name, Category, Inactive, Rate }] }`.
- Produces: `pullJournal(...)` still returns `taxCodes: unknown[]` (copied from `codes`), so `shared/sap-journals.ts` is unchanged.

- [ ] **Step 1: Make the fake in `test/sap-connector.test.ts` return the real shape.** Change the `/journals/tax-codes` response to `{ companyDB: "TESTDB", codes: [{ Code: "OVAT", Name: "Output VAT" }] }`. Add a test `journal pull rejects a tax-code list without a codes array` that returns `{ companyDB: "TESTDB", taxCodes: [] }` and expects `pullJournal` to reject with `ConnectorError` kind `response` and message `The VAT group list has an unexpected format.`
- [ ] **Step 2: Run to verify RED.** Run: `npx tsx --test test/sap-connector.test.ts` (use the repo's own test command from `package.json` if different). Expected: the pull test fails (`unexpected format`) and the rejection test fails (does not reject).
- [ ] **Step 3: Change `JournalTaxCodesResponse` to `{ codes: unknown[]; companyDB?: string }`** and read `taxCodes.codes` for the shape check, the returned `taxCodes` field and the `companyDB` fallback. Keep the returned property name `taxCodes`.
- [ ] **Step 4: Run to verify GREEN.** Run: `npm run typecheck && npm test`. Expected: typecheck clean, all tests pass.
- [ ] **Step 5: Commit** (converter repo, gated like the earlier work: ask first).
  ```bash
  git add server/sap-connector.ts test/sap-connector.test.ts
  git commit -m "fix: read VAT groups from the EIS 'codes' field"
  ```

### Task 2: Pin the EIS journal contract with golden JSON (EIS repo)

**Files:**
- Create: `SAPB1-EIS-API.Tests/Contracts/journals-documents.json`, `journals-branches.json`, `journals-tax-codes.json`
- Create: `SAPB1-EIS-API.Tests/Controllers/JournalContractTests.cs`
- Modify: `SAPB1-EIS-API.Tests/SAPB1-EIS-API.Tests.csproj` (copy `Contracts\*.json` to output)

**Interfaces:**
- Consumes: `JournalController`, the test doubles already used in `JournalControllerTests.cs` (reuse its helper that builds a controller over a fake `SapServiceLayer`).
- Produces: three golden files, fictitious data only: one sales invoice with a vatable line, an exempt line, a zero-rated line, a freight line, a drawn down payment, a cancelled flag; one branch; two VAT groups. `extractedAtUtc` is fixed through a normalisation step in the test (replace the value with `"<time>"` before comparing).

- [ ] **Step 1: Write the failing tests** in `JournalContractTests.cs`: `Documents_MatchGoldenFile`, `Branches_MatchGoldenFile`, `TaxCodes_MatchGoldenFile`. Each runs the controller action, serializes the `OkObjectResult.Value` with the app's JSON options (`JsonSerializerDefaults.Web` as `Program.cs` configures; check and match), normalises `extractedAtUtc`, and compares with the golden file text via `JsonNode.DeepEquals`. Add `TaxCodes_UsesLatestEffectiveRate` asserting a group with lines effective `2020-01-01` rate 12 and `2099-01-01` rate 0 yields rate **12** (the rate in force today, not a future one).
- [ ] **Step 2: Run to verify RED.** Run: `dotnet test SAPB1-EIS-API.Tests/SAPB1-EIS-API.Tests.csproj --filter JournalContractTests`. Expected: golden-file tests fail (files missing); the rate test fails because the factory picks the latest `Effectivefrom` regardless of today's date.
- [ ] **Step 3: Generate the golden files** from the actual serialized output once, review them by eye for field names (`codes`, `branches`, `documents[].sourceIdentity/sourceHash/document`), and commit-ready save them. Do not hand-edit values afterwards.
- [ ] **Step 4: Fix the rate selection** in `JournalResponseFactory.CreateTaxCode` (`Models/JournalResponses.cs`): choose the line with the greatest `Effectivefrom` that is `<= today` (UTC, `yyyy-MM-dd` ordinal compare); if none is effective yet, `Rate` is null. Inject today as a parameter with a default so the test is deterministic: `CreateTaxCode(JsonElement source, DateOnly? today = null)`.
- [ ] **Step 5: Run to verify GREEN.** Run: `dotnet test SAPB1-EIS-API.Tests/SAPB1-EIS-API.Tests.csproj`. Expected: all tests pass (133 + 4).
- [ ] **Step 6: Do not commit yet** (Task 6).

### Task 3: Run the golden files through the converter (converter repo)

**Files:**
- Create: `test/fixtures/eis-journals/documents.json`, `branches.json`, `tax-codes.json` (byte copies of Task 2's golden files)
- Create: `test/sap-eis-contract.test.ts`

**Interfaces:**
- Consumes: `createSapConnector` (as in `test/sap-connector.test.ts`, reuse its fake-fetch helper), `toSource` and `JOURNAL_MAPPING_PROFILES` from `shared/sap-journals.ts`.
- Produces: a test that fails when either repo changes the contract without the other.

- [ ] **Step 1: Write the failing test** `eis golden files pull and convert`: fake fetch serves the three files for the three paths; `pullJournal({reportType:"SJ", period, sapBranch})` resolves; `taxCodes` has the golden length; `toSource` with an approved test profile (`taxCodes` mapping the golden VAT groups, `branches` mapping the golden branch, `companyDB` = golden `companyDB`) returns no errors, one row, and gross = vatable + exempt + zero-rated + VAT. A second test `eis branches golden file feeds the picker` asserts every branch has numeric `BPLID` and string `BPLName` and `listJournalBranches()` returns the same array.
- [ ] **Step 2: Run to verify RED.** Run: `npm test`. Expected: fails only because the fixture files are absent.
- [ ] **Step 3: Copy the three golden files** into `test/fixtures/eis-journals/` (`cp`, not retyped). Put a comment at the top of the test: *"Copies of SAPB1-EIS-API.Tests/Contracts/journals-*.json; re-copy when the EIS contract changes."*
- [ ] **Step 4: Run to verify GREEN.** Run: `npm run typecheck && npm test`. Expected: all pass. If a field mismatch shows, fix the converter (Global Constraints) and add its test first.
- [ ] **Step 5: Commit** (ask first).
  ```bash
  git add test/fixtures/eis-journals test/sap-eis-contract.test.ts
  git commit -m "test: pin the EIS journal contract with golden files"
  ```

### Task 4: Document the endpoints in the EIS repo

**Files:**
- Modify: `Documentation/SAPB1-EIS-API-Technical-Assessment.md` (endpoint section; follow how the withholding endpoints are described there)
- Modify: `Documentation/SAPB1-EIS-API-Client-Server-Deployment-Manual.md` only if it lists endpoints or scopes

**Interfaces:** documentation only; no code.

- [ ] **Step 1: Add the three endpoints** with scope `documents.read`, parameters (`source` ∈ `sales-invoices|purchase-invoices`, `from`, `to`, 92-day limit, optional integer `branch`), the 10,000-document cap (422), the response field list from the golden files, and the statement that credit-memo sources are rejected with 400.
- [ ] **Step 2: Verify.** Run: `grep -n "api/v2/journals" Documentation/*.md`. Expected: all three paths appear, and every parameter name matches `JournalController.cs`.

### Task 5: Live verification against a real SAP Service Layer (manual, needs credentials)

**Files:** none committed. Captured responses stay out of git (they contain taxpayer data).

**Interfaces:** consumes the `.http` samples (`SAPB1-EIS-API.http` lines 58-72) and a non-production company DB.

- [ ] **Step 1: Start the API against the non-production company** and call `GET /api/v2/journals/branches` and `GET /api/v2/journals/tax-codes`. Expected: 200; `branches` non-empty for a multi-branch company; every `codes[].Code/Name/Category` populated and `Rate` non-null for active groups. Record any null field in the working notes.
- [ ] **Step 2: Call `/documents` for one month** for `sales-invoices` and `purchase-invoices`, with and without `branch`. Expected: 200; each document has `DocDate`, `FederalTaxID`, `VatGroup` on every line, `VatSum`, `DocTotal`; `BPL_IDAssignedToInvoice` populated on multi-branch companies. Check `DocDate` is `yyyy-MM-dd` (the converter's period check relies on it).
- [ ] **Step 3: Check the Review Focus cases.** (a) `branch` on a single-branch company; (b) a cancelled invoice and its cancellation document appear with `Cancelled`/`CancelStatus`; (c) an invoice with a drawn down payment shows `DownPaymentAmount`; (d) a deliberately oversized range returns 422 and the converter shows "too large".
- [ ] **Step 4: Run the converter SJ pull** from the UI against that EIS with the profile still `pending-approval`. Expected: the document list shows, unapproved VAT groups are named with their SAP names, no DAT is offered. Then, only with the accountant's approved lists (spec §8), a temporary local profile should reach reconciliation with no discrepancies.
- [ ] **Step 5: Record results** in `Milestones.md` 7.3 (which field names were confirmed, which needed changes) and report any failed check. A renamed Service Layer field becomes its own TDD fix in `JournalResponses.cs`; do not guess names.

### Task 6: Commit in the EIS repo (gated)

**Files:** the journal files plus their dependencies; ask the user which scope.

- [ ] **Step 1: Ask the user** whether to commit the journal work alone or together with the pending withholding work. The journal controller depends on `SapServiceLayer.ListAsync`, which is part of the uncommitted withholding changes (`SapServiceLayer.cs`, `SapServiceLayerTests.cs`, `SapDocumentController.cs`, `SapApiExceptionHandler.cs`), so a journal-only commit would not build on its own. Recommend one commit for the shared paging work and one for the journal files.
- [ ] **Step 2: After approval, run** `dotnet test SAPB1-EIS-API.Tests/SAPB1-EIS-API.Tests.csproj` (expected: all pass), then stage explicit paths only:
  `Controllers/JournalController.cs`, `Models/JournalResponses.cs`, `SAPB1-EIS-API.Tests/Controllers/JournalControllerTests.cs`, `.../JournalContractTests.cs`, `.../Models/JournalResponsesTests.cs`, `.../Contracts/*.json`, `SAPB1-EIS-API.http`, `.../Integration/ApiSecurityIntegrationTests.cs`, the two docs, and the `.csproj`. Commit message ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- [ ] **Step 3: Verify.** Run: `git status --short`. Expected: no journal files left untracked or modified.
