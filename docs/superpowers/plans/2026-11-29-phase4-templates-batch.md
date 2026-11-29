# Phase 4 Templates & Batch Conversion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Downloadable per-form Excel templates and a browser-side batch conversion screen.

**Architecture:** Pure logic in `shared/templates.ts` and `shared/batch.ts` (SheetJS passed in, so Node tests use the npm package and the browser uses the global). UI in `client/batch-client.ts` plus a template button in `client/app.ts`. Batch reuses `buildDat` and the existing `POST /api/conversions` history gate.

**Tech Stack:** TypeScript, SheetJS CE 0.20.3 (incl. `XLSX.CFB` for zip editing), `node --test`.

**Spec:** `docs/superpowers/specs/2026-11-29-phase4-templates-batch-design.md`

## Global Constraints

- `npm run typecheck` and `npm test` pass.
- No new dependencies.
- Template forms: 1600VT, 1601EQ, 2550M, 2550Q, AT, CRB, DJ, CMJ, DMJ, GJ, GL, IJ, PJ, SJ. No 2307/SLSP.
- Guide sheet names: `Example`, `Instructions`, `Lists`.
- History record written before each DAT download; failed save blocks that row.
- No taxpayer data in logs.

## Review Focus

- A heading that also matches another field's alias → test asserts every template heading resolves to exactly its field (Task 1).
- Template Data sheet converted with no rows → buildDat "No valid detail rows" error, shown as Errors (Task 2 test).
- Example sheet values must convert cleanly when copied into Data (Task 1 test: Example sheet → buildDat → no errors).
- A non-.xlsx or corrupt file added to batch → row with Errors "Unable to open", others unaffected (Task 3).
- Two sheets producing the same DAT filename → duplicate flagged (Task 2 test).

---

### Task 1: Template generator

**Files:** Create `shared/templates.ts`, `test/templates.test.ts`.

**Interfaces — Produces:**
- `TEMPLATE_REPORT_TYPES: string[]`
- `GUIDE_SHEETS: readonly ["Example", "Instructions", "Lists"]`
- `templateColumns(reportType): { field: string; heading: string; required: boolean; kind: "tin"|"branch"|"atc"|"rate"|"amount"|"signedAmount"|"date"|"datetime"|"period"|"text" }[]`
- `templateFilename(reportType): string` → `BIR-<type>-template.xlsx`
- `buildTemplate(xlsx: typeof import("xlsx"), reportType): Uint8Array`

- [ ] Tests: headings resolve to exactly their field (alphalist via `findColumns`; ledger via `LEDGER_COLUMNS`); required set equals `getRequiredColumns`; workbook has sheets Data/Example/Instructions/Lists with Lists hidden; Data sheet has header only; Example sheet converts with `buildDat` without errors (period `2026-03`); sheet XML contains `dataValidations` with ATC list reference for alphalist forms and TIN textLength 9; unknown type throws.
- [ ] Implement; run `node --test test/templates.test.ts`; commit.

### Task 2: Batch core

**Files:** Create `shared/batch.ts`, `test/batch.test.ts`. Modify `client/app.ts` data-only branch to use `dataOnlySource`.

**Interfaces — Produces:**
- `dataOnlySource(matrix: Cell[][]): { headers: string[]; rows: Cell[][]; rowNumbers: number[] }`
- `planSheets(sheetNames: string[]): { sheetName: string; skipReason: string | null }[]`
- `evaluateJob({ headers, rows, rowNumbers, reportType, period, agent }): { status: "ready"|"errors"; errors: string[]; result: BuildDatResult | null; sourceRows: number }`
- `flagDuplicateFilenames(jobs: { id: string; filename: string | null }[]): Set<string>`

- [ ] Tests: header detection skips leading blank rows and row numbers are 1-based sheet rows; guide sheets get skip reason; ambiguous headings → errors; empty Data sheet → errors; valid sheet → ready with filename; duplicates flagged.
- [ ] Implement; tests pass; commit.

### Task 3: Batch screen and template buttons

**Files:** Create `client/batch-client.ts`. Modify `client/main.ts`, `client/auth-client.ts` (view list, Auditor hides nav), `index.html` (nav item, `#batch-view`, step-2 template button), `styles.css`.

- [ ] Batch view: form select, period, agent fields, file input (multiple), Validate all, Convert all ready, job table (file, sheet, rows, valid, status, errors/filename, action).
- [ ] Convert row: sha256 DAT + workbook, `POST /api/conversions` (`sourceMode: "data-only"`), then download. Errors on convert → `FAILED/CONVERSION_ERROR` record.
- [ ] Template button on step 2 and batch screen downloads `buildTemplate(globalThis.XLSX, type)`.
- [ ] `npm run typecheck`, `npm test` (incl. client-selectors test), browser check; commit.

### Task 4: Docs

- [ ] Update `Milestones.md` Phase 4 and `README.md`; commit.
