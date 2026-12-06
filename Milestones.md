# Project Milestones: BIR Excel-to-DAT File Converter

This document outlines the phased roadmap, technical specifications, and milestones for the BIR Excel-to-DAT File Converter. It reflects completed capabilities, active developments, and planned enhancements aligned with official Bureau of Internal Revenue (BIR) specifications and [AGENTS.md](file:///c:/Users/MSSC/OneDrive%20-%20mseedsystems.com/Documents/GitHub/DatFile%20Project/AGENTS.md).

The converter is being delivered as a **feature of CoreSeed**. Its ERP integration is **SAP Business One**: operators manually pull source data through the BIR API Integration service. Excel upload and SQL→JSON result import remain supported source modes. All three sources feed the same validation, DAT generation and reconciliation engine.

---

## Progress Overview

| Phase | Description | Status |
|---|---|---|
| **Phase 1** | Security, Identity & User Management | Core Completed; Security Hardening (1.1) Planned — identity to be delegated to CoreSeed (Phase 7) |
| **Phase 2** | Schema Structure & BIR Form Coverage | In Progress (VAT SAWT & BOA Complete; WHT/Final WHT Expanding) |
| **Phase 3** | Pre-Conversion Validation & Smart Normalization | Completed |
| **Phase 4** | Downloadable Excel Templates & Batch Engine | In Progress (templates and batch engine implemented; 2307/SLSP templates and two report-layout items blocked on business input) |
| **Phase 5** | Adaptive UI & Operator Experience | Completed |
| **Phase 6** | Data Reconciliation & BIR Compliance Verification | Planned |
| **Phase 7** | CoreSeed Integration & SAP Business One Data Source | In Progress (SAP pull implemented; mapping approval and UAT pending) |
| **Phase 8** | DAT Conversion History & Audit Trail | In Progress (standalone history, verification and integrity checks implemented; retention period, identifier decisions and CoreSeed storage pending) |

---

## Phase 1: Security, Identity & User Management

Enhance application access control and user management to safeguard taxpayer information and prevent unauthorized configuration changes.

*These items cover the standalone application only: local accounts, Argon2id hashing, recovery tokens and the admin user panel. As a CoreSeed feature, they are replaced by CoreSeed identity and role mapping (Phase 7.1).*

- [x] **Password Security Upgrade**
  - [x] Migrate credential hashing from `scrypt` to `Argon2id` with unique salt per user.
  - [x] Enforce strong password complexity rules (minimum 12 characters, mixed case, numbers, and symbols).
- [x] **Role-Based Access Control (RBAC)**
  - [x] Implement user roles: `Administrator`, `Standard User`, and `Auditor`.
  - [x] Restrict template editing, system configurations, and user management to Administrators.
- [x] **User & Admin Dashboards**
  - [x] Separate dashboard views for Standard Users (conversion workflow, recent exports) and Administrators.
  - [x] Admin management panel: view user list, enable/disable accounts, reset credentials, and view system status.
- [x] **Account Recovery & Lifecycle**
  - [x] Implement recovery-token validation/expiry and administrative password reset; production token delivery is superseded by CoreSeed identity in Phase 7.
  - [x] Session management enhancements (configurable timeout, forced invalidation on password change).
- [x] **Privacy & Audit Logging**
  - [x] Maintain an audit trail of conversion activities (timestamp, user ID, report type, record counts, control totals).
  - [x] Ensure taxpayer identification numbers and sensitive personal data are never logged to console or disk.

### 1.1 Security Hardening (Review DEV-2026-004)

Fixes for the findings in the *Security & Technical Design Review Change Log* (25 November 2026). Plan: [docs/superpowers/plans/2026-11-27-security-hardening.md](docs/superpowers/plans/2026-11-27-security-hardening.md).

#### Required before release

- [ ] **Self-registration lockdown (SA-01, SA-02):** public registration ignores any `role` field and is closed once the first account exists, unless `DAT_ALLOW_SELF_REGISTRATION=1`.
- [ ] **Administrator-issued recovery tokens (SA-04, SA-06):** the recovery request never returns a token; administrators issue one-time, 15-minute tokens from the user panel.

#### Recommended

- [ ] **Sign-in ordering and auditing (SA-03, SA-11):** verify the password before the disabled-account check; audit every failed sign-in; do not store emails typed for unknown accounts.
- [ ] **Rate limiting and account lockout (SA-14):** limits on sign-in, registration and recovery; lock an account after 5 failed sign-ins in 15 minutes; `X-Forwarded-For` trusted only when `DAT_TRUST_PROXY=1`.
- [ ] **CSRF defence:** reject cross-site (`Origin`, `Sec-Fetch-Site`) and non-JSON state-changing requests; extra origins via `DAT_ALLOWED_ORIGINS`.
- [ ] **Server-side Auditor restrictions and audit input validation (SA-08, SA-10, SA-12):** Auditors cannot post conversions or read Recent Exports; client audit `status`, `reportType` and `details` are validated against fixed values, so no free text (and no TIN or name) is stored.
- [ ] **Tamper-evident audit trail (SA-13):** hash-chained entries with a chain check in System Status; entries over the 2,000 limit are archived, not discarded; a corrupt audit file stops start-up.
- [ ] **Administrator safeguards (SA-07):** no self-demotion or self-disable; at least one active Administrator always remains.
- [ ] **Session idle timeout (SA-05):** 30-minute idle timeout (`SESSION_IDLE_MS`) in addition to the 8-hour limit; expired sessions are pruned.
- [ ] **Production guardrails (SA-15, TD-01):** refuse weak Argon2id settings and `DAT_TEST_FAST_HASH` in production; add HSTS (production), `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy` and `X-Frame-Options`; pin Node.js 24 or later in `engines`; add an `npm audit` script.
- [ ] **Browser-side safeguards:** 25 MB workbook upload limit; CSV export guarded against formula injection (negative amounts unchanged).

**Deferred to Phase 7 / operations:** MFA and SSO (CoreSeed identity), encryption at rest for saved entity TINs (CoreSeed storage), TLS termination, SAP client-secret rotation, incident-response runbook, off-host audit archive backup, manual tracking of SheetJS advisories (the CDN package is not covered by `npm audit`).

*Open item:* exact minimum Node.js version that provides `crypto.argon2` (V-01).

---

## Phase 2: Schema Structure & BIR Form / Report Coverage

Implement and verify exact BIR data structures, file formats (.DAT), and field mappings.

### 2.1 Final Withholding Tax (Final WHT)
*Decision (29 November 2026):* 1601-FQ is generated as a DAT file on an approved, unverified layout. 0619-F and 2306 have no BIR DAT format, so they produce Excel worksheets. Design: [docs/superpowers/specs/2026-11-29-final-withholding-tax-design.md](docs/superpowers/specs/2026-11-29-final-withholding-tax-design.md).

- [ ] **0619-F**: Monthly Remittance Return of Final Income Taxes Withheld.
  - [x] SQL-result JSON contract exposed for browser and server consumers.
  - [x] Remittance worksheet (`shared/final-tax.ts`): tax base and tax withheld per ATC and rate for the month, plus the payee list, as Excel to key into eBIRForms/eFPS. Rows must belong to the selected month; a quarter-end month shows a notice that the third month is reported on 1601-FQ. Not a DAT file (AC-022 still holds).
  - [ ] No BIR DAT format exists for 0619-F (filed in eBIRForms/eFPS). Revisit only if an official layout is supplied.
- [ ] **1601-FQ**: Quarterly Alphalist of Payees for final tax (QAP).
  - [x] DAT generation in the wizard, batch, templates and history: `HQAP,H1601FQ` header, `D1,1601FQ` details, `C1,1601FQ` control; filename `<TIN><Branch><MMYYYY>1601FQ.DAT`.
  - [ ] **Verify the layout.** *Assumption:* the 1601-EQ QAP layout with 1601-FQ form codes; the BIR documentation gives only the filename rule. Every file shows "layout not yet verified". Needed: a reference DAT exported from the BIR Alphalist Data Entry and Validation module (v7.4, in `Datfile validator/`) for 2–3 fictitious payees; then update `test/golden/expected/1601FQ.dat` and remove `layoutVerified: false`.
- [ ] **EWT 2306**: Certificate of Final Tax Withheld At Source.
  - [x] Certificate data worksheet: one row per payee, ATC and rate for the calendar quarter, with 1st/2nd/3rd-month income when every row has a Reporting Month.
  - [ ] Printable 2306 certificates (needs the official form layout), payor/payee addresses (not in the source columns), and a confirmed certificate period rule (*assumed:* calendar quarter of the selected month).

### 2.2 Expanded Withholding Tax (WHT)
- [ ] **0619-E**: Monthly Remittance Form of Creditable Income Taxes Withheld.
- [ ] **1601-EQ**: Quarterly Remittance Return of Creditable Income Taxes Withheld.
  - [x] QAP (Quarterly Alphalist of Payees) DAT detail and control record generation.
  - [ ] Integration of complete 1601-EQ return schema with payment/remittance data.
- [ ] **EWT 2307**: Certificate of Creditable Tax Withheld At Source:
  - [ ] EWT 2307 Monthly consolidation.
  - [ ] EWT 2307 Quarterly consolidation.
  - [ ] EWT 2307 Per-Transaction granularity.

### 2.3 Value-Added Tax (VAT) - SAWT
- [x] **2550M**: Monthly Value-Added Tax Declaration (SAWT 2550M) — *Completed with 10-field header, 15-field detail, 7-field control structure*.
- [x] **2550Q**: Quarterly Value-Added Tax Return (SAWT 2550Q) — *Completed with multi-detail summation and control totals*.

### 2.4 BIR Reports / SLSP (Summary List of Sales and Purchases)
*Implemented 29 November 2026* from the Sales and Purchase Transaction layouts in `Documentation/Documentation.pdf` (field tables and sample DAT files). Design: [docs/superpowers/specs/2026-11-29-slsp-design.md](docs/superpowers/specs/2026-11-29-slsp-design.md).

- [x] **Purchase Transactions** (`SLP`, SLSP Purchases): `H,P` header with totals of exempt, zero-rated, services, capital goods, other than capital goods and input VAT, then creditable and non-creditable input VAT, RDO, return date and VAT rate; one `D,P` detail per row; no control record. Filename `<TIN>P<MMYYYY>.DAT`. Reproduces the documentation's sample DAT byte for byte (`test/slsp.test.ts`).
- [x] **Sales Transactions** (`SLS`, SLSP Sales): `H,S` header with totals of exempt, zero-rated, taxable net of VAT and output VAT; one `D,S` detail per row. Filename `<TIN>S<MMYYYY>.DAT`. Matches the sample's visible detail lines.
  - [x] Excel templates follow the documentation's sample Excel headings (`client_TIN` / `Vendor_TIN`, `companyName`, `exempt`, `zeroRated`, ...); the BIR report headings ("Amount Of Exempt Sales", ...) are accepted as aliases.
  - [x] Checks: 9-digit TIN; Company Name, or Last and First Name; optional `totalSales`, `grossTaxable`, `taxableNetofVat`, `totalPurchases` must equal the sum of their parts; one VAT rate per file, required on rows with taxable amounts.
  - [x] Trade name and two address lines for the header, entered with the agent details (wizard step 3 and Batch).
  - [ ] **Assumptions to confirm** (taken from the sample DAT where the field table disagrees or is silent):
    - RETRN_PERIOD is the last day of the month (`MM/DD/YYYY`) in header and details; the field table says `MM/YYYY` for details.
    - TAX_RATE is written without decimals when whole (`12`).
    - Purchases TOTAL_CREDIT = total input VAT and TOTAL_NONCREDIT = 0.00, as in the sample; there is no source column for creditability.
    - One detail per source row (no consolidation per TIN); CRLF line endings; monthly return period.
  - [ ] Validate generated files in BIR RELIEF.
- [ ] **Sales Report**: Transaction-level sales reconciliation report.
- [ ] **Purchase Report**: Transaction-level purchase reconciliation report.

### 2.5 Books of Accounts (BOA)
- [x] **AT — Audit Trail**: Header and detail record formatting.
- [x] **CRB — Cash Receipt Book**: Debit/credit balancing and control records.
- [x] **DJ — Disbursement Journal**: Supplier disbursements, check numbers, and CDJ controls.
- [x] **CMJ — Credit Memo Journal**: Customer credit memo details and control totals.
- [x] **DMJ — Debit Memo Journal**: Vendor debit memo details and control totals.
- [x] **GJ — General Journal Book**: Journal entries with reference numbers and control totals.
- [x] **GL — General Ledger Book**: Account movements, debit/credit entries, and balances.
- [x] **IJ — Inventory Journal**: Inventory movements, warehouse codes, quantities, and totals.
- [x] **PJ — Purchase Journal**: Vendor purchases with VAT breakdown and CPJ controls.
- [x] **SJ — Sales Journal**: Customer sales with VAT breakdown and CSJ controls.

---

## Phase 3: Pre-Conversion Validation & Smart Normalization Engine

Guarantee input data integrity prior to DAT generation to eliminate malformed filings.

- [x] **Tax Identifier & Identity Validation**
  - [x] Strict 9-digit TIN format verification + 3 to 4-digit branch code validation (no blind zero padding).
  - [x] 3-digit RDO code verification.
  - [x] Name cleansing: remove invalid special characters while preserving registered legal business names.
  - [x] Enforce field length limits (e.g., 30 characters for SAWT individual name parts, 50 characters for entity names).
- [x] **ATC & Tax Rate Cross-Validation**
  - [x] Built-in validation reference generated from the BIR DAT validator [regatc.dbf](file:///c:/Users/MSSC/OneDrive%20-%20mseedsystems.com/Documents/GitHub/DatFile%20Project/Documentation/regatc.dbf), including 521 unique ATC codes and their validator tax/form metadata.
  - [x] Verification that assigned ATC codes exist in the authoritative validator reference. Tax-rate cross-validation remains dependent on an official ATC/rate source because `regatc.dbf` does not contain tax-rate values.
- [x] **Date & Period Normalization**
  - [x] Support flexible input date formats (`MM/DD/YYYY`, `DD/MM/YYYY`, `YYYY-MM-DD`, and Excel serial dates).
  - [x] Validate reporting periods against the selected reporting month and tax quarter.
- [x] **Intelligent Column Mapping**
  - [x] Extended synonym dictionary for ERP exports (SAP Business One, Oracle NetSuite, Microsoft Dynamics, QuickBooks).
  - [x] Fuzzy matching for common column variations with user-confirmation prompts for ambiguous fields.

---

## Phase 4: Downloadable Excel Templates & Batch Processing Engine

Provide standard inputs and multi-file processing efficiency for accounting teams.

*Design and plan:* [docs/superpowers/specs/2026-11-29-phase4-templates-batch-design.md](docs/superpowers/specs/2026-11-29-phase4-templates-batch-design.md), [docs/superpowers/plans/2026-11-29-phase4-templates-batch.md](docs/superpowers/plans/2026-11-29-phase4-templates-batch.md).

- [ ] **Downloadable Official Excel Templates**
  - [x] Ready-to-use `.xlsx` templates for every form the converter supports: 1600VT, 1601EQ, 1601FQ, 0619F, 2306, 2550M, 2550Q, SLS, SLP and the Books of Accounts (AT, CRB, DJ, CMJ, DMJ, GJ, GL, IJ, PJ, SJ). Built in the browser from the converter's own column definitions (`shared/templates.ts`); download from wizard step 1 once a form is selected, or from the Batch Conversion screen.
  - [ ] Template for 2307 — *blocked:* no approved field mapping or converter support yet (AGENTS.md §4).
  - [x] Excel data validation: ATC dropdown from the validator reference (hidden Lists sheet), TIN length 9 and branch length 3–4 with the Text cell format, tax rate 0–99.99, non-negative amounts, name lengths. Verified by opening every template in Microsoft Excel.
  - [x] Sample rows (fictitious, on a separate Example sheet that is never converted), required headings marked `*`, and an Instructions sheet with per-column rules.
- [x] **Selectable Source Mode** (wizard step 2)
  - [x] Excel data-only mode (existing header/alias matching).
  - [x] Excel BIR report-layout mode for formatted MAP / QAP / SAWT alphalists, with Grand Total reconciliation and agent pre-fill.
  - [ ] Confirm the rule for individual payee names printed in the combined "INDIVIDUAL (Last Name, First Name, Middle Name)" column (currently blocked, not split).
  - [ ] Obtain a QAP export whose headings line up with its data columns (the sample `QAP.xlsx` has 12 data columns under 9 headings and is refused).
- [x] **Batch Conversion Engine** (`shared/batch.ts`, `client/batch-client.ts`)
  - [x] Multi-file queue. *Decision (29 November 2026):* one batch has one return period and one withholding agent. Each row has its own form, so the files in a batch differ by form or schedule, not by branch or period.
  - [x] Multi-sheet workbook processing: every worksheet is a row; template guide sheets are listed as skipped, never dropped.
  - [x] Batch dashboard: per-row status (Ready, Errors, Skipped, Converted), source rows → DAT detail records, error list, DAT filename and Doc Control No. Rows that would produce the same DAT file, ambiguous headings and record-count mismatches block conversion. Every DAT file is released only after its history record is saved (Phase 8.1).

---

## Phase 5: Adaptive UI & Modern Operator Experience

Create a responsive, user-friendly interface based on reference designs (`reference/image.png`, `reference/image.jpg`). Design: `docs/superpowers/specs/2026-11-24-phase5-coreseed-ui-design.md`.

- [x] **Adaptive Responsive Layout**
  - [x] Modern CoreSeed-style layout (sidebar, breadcrumb top bar, dark sign-in) responsive across desktop, laptop and tablet displays, with a drawer below 1024 px. Checked at 1440, 1024, 820 and 390 px.
  - [x] Multi-step conversion wizard: Select form -> Upload & worksheet -> Metadata -> Pre-flight review -> Export. *Form selection stays first because the SAP pull and BIR report-layout modes need the form before reading data.*
  - [x] Official CoreSeed logo in use (cropped from `reference/` into `assets/`): full logo on the sign-in brand panel, leaf mark + wordmark in the sidebar and sign-in form, leaf mark as the favicon.
- [x] **Interactive Pre-Conversion Data Grid**
  - [x] Full worksheet grid (50 rows per page, errors-only filter) with inline error highlighting of rows and cells, and an Issues list that jumps to the row.
    - [ ] Cell highlighting for the Books of Accounts labels `Customer TIN`, `Vendor Name` and `Customer/Vendor Address`, and `Customer Name` in CMJ/SJ. These rows are flagged, but no cell is marked yet.
  - [x] Summary cards: Total Rows, Valid Records, Errors Flagged, and the report's own control totals (Total Tax Base / Tax Withheld for withholding and SAWT reports; debit/credit, net or amount for Books of Accounts). Totals show only when there are no errors.
  - [x] Generate stays disabled until pre-flight is clean. Leaving pre-flight with errors records one `FAILED` audit entry per visit.
- [x] **Export & Delivery Center**
  - [x] DAT file download using the BIR filename rule (`<TIN><Branch><MMYYYY><Form>.DAT`), with file facts (records, size, CRLF).
  - [x] One-click reconciliation summary as CSV, Excel, or PDF (print dialog), with no payee data.

---

## Phase 6: Data Reconciliation & Official BIR Verification

Ensure absolute mathematical consistency and compliance with BIR filing utilities.

- [ ] **Automated Source-to-DAT Reconciliation**
  - [ ] Reconcile record counts: Source Excel rows = Detail DAT lines = Control Record count.
  - [ ] Reconcile control totals: Sum of Detail amounts = Control Record total (Tax Base, Tax Withheld, Net Sales).
  - [ ] Strict blocking: Prevent file generation if discrepancies exist between detail rows and control records.
  - [x] SAP pull: source-to-DAT reconciliation runs before download, and a mismatch blocks the file (see 7.3).
- [ ] **Compliance Verification with BIR Validators**
  - [ ] Automated regression testing against accepted DAT reference files.
  - [ ] Integration validation with official BIR testing utilities:
    - *Alphalist Data Entry and Validation (v7.4)* for 1600VT, 1601EQ, 2550M, 2550Q.
    - *BIR RELIEF System* for SLSP Sales and Purchases.
- [ ] **Versioned BIR Layout Profiles**
  - [ ] Support format profiles for legacy vs. amended BIR layouts (e.g., TRAIN law and EOPT amendments).
  - [ ] Regression test fixtures for each supported layout version.

---

## Phase 7: CoreSeed Integration & SAP Business One Data Source

The converter runs as a feature of CoreSeed, which provides hosting, identity and access control. Source data comes from a manual, operator-initiated SAP Business One pull, an Excel upload or an SQL→JSON result import. SAP Business One is the only ERP integrated in this project. All three sources feed the same validation, DAT generation and reconciliation engine.

### 7.1 CoreSeed Feature Integration
- [ ] Package the converter as a CoreSeed module or feature: route, navigation entry, and shared layout and styling.
- [ ] Delegate authentication and sessions to CoreSeed. Map CoreSeed roles to converter permissions (`Administrator`, `Standard User`, `Auditor`). In CoreSeed mode, retire local `data/users.json` accounts, self-registration and the recovery-token flow.
- [ ] Write conversion audit records to CoreSeed's audit store, still excluding taxpayer identifiers and source-row data.
- [ ] Store audit records, the SAP connection configuration and generated-DAT history in CoreSeed's persistent storage. This replaces the earlier standalone PostgreSQL plan.
- [ ] Add a Doc Control No. to generated outputs and reconciliation reports.
- [ ] Prepare wireframes for the workflow embedded in CoreSeed, including the client-facing UI.

### 7.2 Source Contract & Mapping Profiles
- [ ] **SAP connection settings**: the `SAP_BIR_API_*` settings (endpoint, token URL, client credentials) are kept in CoreSeed secret storage, never in source code or logs.
- [ ] **Common source contract**: every source (SAP pull, Excel upload, SQL→JSON import) returns records using the converter's canonical field names, the same keys the Excel column mapping produces. Existing validation and DAT generation (`buildDat`) are reused unchanged.
  - Other supported sources:
    - [x] SQL→JSON result import (`source-adapters.js`), with schema validation and `pending-approval` mapping profiles.
    - [ ] Approve mapping profiles (candidates: 1601FQ → 1601EQ, 0619F → 1601EQ). Define sources for payee branch codes and individual Last/First/Middle names, which the SQL results do not provide.
- [ ] **SAP field-mapping profiles** (SAP withholding-tax code → BIR ATC), maintained as approved mapping documents. Unmapped fields are flagged for review, never guessed (AGENTS.md §4).

### 7.3 SAP Business One via the BIR API Integration Project
- [ ] The DAT File project pulls SAP B1 data through the BIR API Integration service (`SAPB1-EIS-API`), which reads the SAP Service Layer. The converter never calls SAP directly.
- [ ] Required additions in the BIR API Integration project:
  - [x] Period / date-range document listing endpoints: `GET /api/v2/withholding-tax/documents?source=…&from=…&to=…` (by `DocDate`, max 92 days, follows Service Layer paging, all-or-nothing with a 10,000-document cap) and `GET /api/v2/withholding-tax/codes` (WTCode → `OfficialCode`).
  - [ ] Withholding-tax extraction (withholding-tax lines, business partner TIN and branch, withholding-tax code):
    - [x] from AP invoices and AP credit memos (invoice-category withholding) for 1601-EQ;
    - [x] from AR invoices and AR credit memos for SAWT 2550M and 2550Q;
    - [ ] from outgoing and incoming payments (payment-category withholding codes). These lines are currently flagged and block conversion;
    - [ ] 1600VT and 0619-E report mappings.
  - [ ] Document and journal feeds for Books of Accounts and SLSP. Specified for the Sales and Purchase Journals (`GET /api/v2/journals/documents`, `/branches`, `/tax-codes`, see `docs/superpowers/specs/2026-12-02-sap-sj-pj-pull-design.md`); **not yet built in the EIS API repository**. AT, CRB, DJ, CMJ, DMJ, GJ, GL, IJ and SLSP feeds are not started.
- [x] Service-to-service authentication: the converter obtains a JWT with the `documents.read` scope through the OAuth 2.0 client-credentials grant, over HTTPS only (`sap-connector.js`, `SAP_BIR_API_*` settings).
- [x] Converter side: SAP pull source mode with document review and exclusion, consolidation per payee TIN, branch, ATC and rate with credit memos netted, source-to-DAT reconciliation before download, and `SAP_PULL` audit records (`sap-withholding.js`, `/api/connectors/sap/*`).
- [x] Converter side for SJ and PJ: SAP pull per month and SAP branch, one row per invoice, approved per-company VAT tax-code list and SAP→BIR branch map, document review and exclusion, source-to-DAT reconciliation (count, seven control totals, branch code) before download (`shared/sap-journals.ts`). Untested against a live EIS API or SAP.
- [ ] Approve the `SAPB1-JRNL-to-SJ` and `-PJ` profiles (currently `pending-approval`, empty lists): the client's VAT group list (vatable / exempt / zero-rated), the SAP branch → BIR branch-code map, the gross / discount / net derivation, the PJ reference (`NumAtCard`), the treatment of cancelled invoices and down payments, and that local currency is PHP.
- [ ] Approve the `SAPB1-WTAX-to-1601EQ`, `-2550M` and `-2550Q` mapping profiles (currently `pending-approval`; conversion is refused until they are approved).
- [ ] Confirm the SAP withholding-tax code → BIR ATC mapping (`OfficialCode` assumed), and where individual payees' last, first and middle names come from (standard SAP B1 provides only `CardName`).
- [ ] Confirm the Service Layer field names against the client's SAP version (`WithholdingTaxDataCollection`, `OfficialCode`, `BPL_IDAssignedToInvoice`, `Cancelled`), how cancelled documents should be reported, the fiscal calendar (quarters are calendar quarters), and that local currency is PHP.
- [ ] Verify against a live or UAT SAP company, then against the BIR Alphalist Data Entry and Validation module.
- *Decision:* the data flow is a **manual pull initiated from the DAT File project**. No SAP add-on will push documents to the converter.

### 7.4 Manual Pull Workflow (Operator-Initiated)
- [ ] Guided pull steps:
  1. Confirm the SAP Business One connection status.
  2. Choose the BIR form or report and the reporting month or quarter.
  3. Review the retrieved source documents and select or exclude individual documents.
  4. Inspect the payload in the preview grid, with existing pre-conversion validation and inline errors.
  5. Generate the DAT file and the reconciliation summary.
- [ ] No automatic or scheduled pulls. Every pull is started by a user and audited: who, when, connection, form, period and record counts, with no taxpayer data.
- [ ] Treat pulled data as read-only source. Record each document's source identity (company database, object type, `DocEntry`, source hash) for reconciliation back to the ERP.

### 7.5 Security & Verification
- [ ] Keep secrets outside source control, rotate credentials, and prevent secrets or taxpayer data from entering logs or diagnostics.
- [ ] Apply CSRF and Origin validation to state-changing endpoints, rate limits to sensitive endpoints, and appropriate security headers.
- [ ] Establish dependency vulnerability scanning, supported Node.js runtime updates, patching, and an incident-response process.
- [ ] Test CoreSeed role mapping and access boundaries, including disabled users and role changes.
- [ ] Test connector failures: authentication errors and an unavailable SAP Service Layer or BIR API Integration service must produce meaningful error messages, with no partial DAT output.
- [ ] Reconcile every pull: selected source documents = DAT detail records = control record count.
- [ ] Run regression tests on the Excel-upload and SQL→JSON paths so that existing conversions keep working.

---

## Phase 8: DAT Conversion History & Audit Trail

Keep a complete, tamper-evident history of every DAT conversion, so any DAT file can be traced back to who produced it, when, from which source, and with what totals.

*Current state (27 November 2026):* implemented in the standalone application (`history.js`, `history-client.js`, `/api/conversions*`, `test/history.test.js`). The browser saves a history record through `POST /api/conversions` before the DAT download is released, and the server writes the matching `CONVERSION` audit entry. The old client-posted `POST /api/audit/conversion` returns 410, which closes SA-10 for conversions. *Limitation:* DAT files are generated in the browser, so the server stores the SHA-256 the browser reports and cannot recompute it.

### 8.1 Conversion History Record

- [x] One history record per conversion attempt, with a unique conversion ID and timestamp. It holds:
  - user and role;
  - source mode (SAP pull, Excel data-only, Excel BIR report-layout, SQL→JSON);
  - form or report, and reporting month or quarter;
  - record counts and control totals;
  - outcome (`SUCCESS`, `FAILED` or `BLOCKED`, with the blocking reason category);
  - reconciliation result.
- [x] DAT file fingerprint: SHA-256 hash, size in bytes, record count and line-ending check of the generated file.
- [x] Source fingerprint: for Excel, the workbook's SHA-256 hash and the worksheet name. For SAP pull, the SAP connection name, date range and a hash of the selected `DocEntry` list (see 7.4). For SQL→JSON, the payload hash.
- [x] The server writes the record **before** the download is released. If the record cannot be saved, the download is blocked. This closes SA-10.
- [x] Assign the Doc Control No. (7.1) to each successful conversion and show it on the reconciliation summary. *Assumed format `DCN-YYYY-NNNNNN` (year and history sequence); confirm against the CoreSeed document-control convention.*
- [x] Link regenerations: a later successful conversion for the same form, period and withholding agent marks the earlier one as superseded and links the two.

### 8.2 History Screen & Verification

- [x] Conversion History screen with filters: date range, form, period, user, source mode and outcome. Standard Users see their own conversions; Administrators and Auditors see all. The screen is read-only, with no edit or delete.
- [x] Conversion detail view: all record fields, the reconciliation summary, and the supersession chain.
- [x] **Verify a DAT file:** the user selects a DAT file, the browser computes its SHA-256 hash, and the screen shows the matching conversion or "No matching conversion found."
- [x] Export filtered history to CSV and PDF for auditors, with no payee data.

### 8.3 Integrity, Retention & Privacy

- [x] History records are hash-chained with the scheme planned in 1.1 (`sha256(prevHash + "\n" + record)`), and a corrupt file stops start-up. Records are never edited or deleted through the application. The general audit log still needs its own chain (1.1, SA-13).
- [ ] Retention: archive records instead of discarding them. *[TODO: confirm the required retention period against the applicable BIR record-keeping rules.]*
- [x] No payee TINs, names, addresses or source-row values are stored in history (AGENTS.md §10).
- [ ] *Decision needed:* whether the withholding agent's TIN, branch and the DAT filename (`<TIN><Branch><MMYYYY><Form>.DAT`) may be stored in history. *Interim:* none of them is stored. Supersession uses an HMAC of agent TIN + branch + form + period, keyed by `data/conversion-history.json.key` or `DAT_HISTORY_KEY`.
- [ ] *Decision needed:* whether to keep a copy of each generated DAT file. It contains payee data, so it needs encryption at rest, restricted access and approval before it is implemented. *Interim:* no copy is kept. Files are matched by hash only.
- [ ] In CoreSeed mode, history records move to CoreSeed's persistent storage and audit store (7.1).

### 8.4 Verification

- [x] Tests (`test/history.test.js`, plus a headless-browser end-to-end run): a record is created for every success, failure and block; a failed history save blocks the download; Auditors cannot create records; the hash of a downloaded DAT file matches its history record; an edited record fails the chain check.
- [x] Reconcile history against the audit log: every `CONVERSION` audit entry has one history record and vice versa (`GET /api/conversions/integrity`, shown to Administrators and Auditors). Audit entries from before Phase 8 have no `conversionId` and are reported as legacy. History older than the oldest retained audit entry (2,000 cap) cannot be reconciled until 1.1 archives audit overflow.
