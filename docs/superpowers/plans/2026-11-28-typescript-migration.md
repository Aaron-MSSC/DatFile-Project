# TypeScript Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the BIR Excel-to-DAT converter from plain JavaScript (CommonJS + UMD globals) to strict TypeScript. Every generated DAT file must stay byte-for-byte the same, and all 100 existing tests must keep passing.

**Architecture:** Three stages. (1) Pin the current DAT output with golden files. (2) Convert the module system to ES modules while the code is still plain JS. The browser gets one esbuild bundle instead of nine `<script>` tags, and the Node side runs as native ESM. (3) Rename the files to `.ts` in groups and add types. This last stage changes no behavior, so each group only needs `tsc --noEmit`, the tests and the golden files to pass. Node 24 runs `.ts` directly through native type stripping, so the server and the tests need no build step. Only the browser bundle is built.

**Tech Stack:** Node 24.21 (native type stripping), TypeScript 5.x (type-check only, `noEmit`), esbuild (browser bundle), `node:test`, SheetJS `xlsx` 0.20.3 (its bundled types).

**Spec:** No separate spec exists. This plan is the decision record. The project rules in `AGENTS.md` apply in full, especially §5 and §6 (DAT output must be verified and reconciled, never assumed) and §12 (existing behavior must not override BIR specifications).

## Global Constraints

- DAT output must not change: same bytes, same `\r\n` line endings, same filenames. The golden test from Task 1 is the gate for every later task.
- `npm test` must pass at the end of every task. The test count may only grow from 100.
- Node floor: `"engines": { "node": ">=24.0.0" }`. Use native type stripping. Do not add ts-node or tsx.
- Use erasable TypeScript syntax only (`erasableSyntaxOnly: true`): no `enum`, no `namespace`, no constructor parameter properties. Use `as const` objects and union types instead.
- Relative imports must name the real file extension (`./converter.ts`). Set `allowImportingTsExtensions: true`.
- The original Excel files and anything under `Documentation/` must not be modified.
- Golden fixtures may only contain fictitious TINs and names. Never copy data from `Documentation/Mock data_DO NOT PUSH` or `data/`.
- Do not move a file and refactor its logic in the same task. A diff should show either a move/type change or a logic change, never both.
- Allowed new dependencies (devDependencies only): `typescript`, `esbuild`, `@types/node`.

## Review Focus

1. **Schema JSON served at `/schemas/*`**: after the ESM switch, `server.js` must still resolve `Documentation/SQL_to_JSON/*.json` from the project root (`import.meta.dirname`, not `process.cwd()`). Covered by the existing `schema-server.test.js`. Task 2 adds a test that starts the server from a different working directory.
2. **`xlsx` global in the browser**: the vendor `xlsx.full.min.js` must load before the bundle, and the bundle must read `globalThis.XLSX` without importing `xlsx` (importing it would bundle a second 1 MB copy). Task 2 adds a test asserting that the bundle size stays under 600 KB and that the bundle contains no `SheetJS` banner.
3. **Cross-script globals (`window.DatAuth`, `window.DatHistory`, `window.DatUiHelpers`, `window.DatAgentAutofill`)**: after bundling these become imports. A missed reference fails silently at runtime, because `window.DatAuth && ...` just returns `undefined`. Task 2 adds a test that greps `client/` for `window.Dat` and expects zero hits.
4. **`strict` null handling in `converter.ts`**: adding `?? ""` or `!` to satisfy the compiler can change the output for blank cells (for example `""` turning into `"0.00"`). Task 4 adds golden fixtures with blank optional cells for every report type.
5. **`app-source.test.js` reads `app.js` by path**: after the move it must read `client/app.ts`. The double-escape check must not silently pass because the file is missing. Task 2 makes the test assert that the file exists.

---

### Task 1: Golden DAT reconciliation harness (on the current JS)

Pins today's output before anything moves. No source file changes.

**Files:**
- Create: `test/golden/fixtures/<REPORT>.json`, one per key of `REPORTS` in `converter.js:10` (`AT, CRB, CMJ, DMJ, DJ, CDJ, GJ, GJB, GL, GLB, IJ, PJ, SJ` plus every alphalist/form key in that object, such as `1600VT`)
- Create: `test/golden/expected/<REPORT>.dat`
- Create: `scripts/capture-golden.js`
- Create: `test/golden.test.js`

**Interfaces:**
- Produces: fixture shape `{ "headers": string[], "rows": unknown[][], "reportType": string, "period": "YYYY-MM", "agent": { "tin": string, "branch": string, "rdo": string, "name": string } }`, which is exactly the argument of `buildDat` (`converter.js:1190`). Expected file = `result.text` written as raw bytes, plus `result.filename` stored in the fixture as `"expectedFilename"`.

- [ ] **Step 1: Write the fixtures.** Use `getRequiredColumns(reportType)` for the headers. Each fixture needs ≥3 rows of fictitious data, including one negative amount and one row with an optional column left blank where the report allows it. Use agent `{ tin: "987654321", branch: "3333", rdo: "143", name: "SAMPLE AGENT CORP" }`, the same one `report-layout.test.js` uses. Every fixture must give `buildDat(...).errors` deep-equal to `[]`. A fixture that cannot reach zero errors goes into the task report as an open item. Do not force it.
- [ ] **Step 2: Implement `scripts/capture-golden.js`.** It reads every fixture, runs `buildDat` and writes `expected/<REPORT>.dat` with `fs.writeFileSync(path, result.text, "utf8")`. It refuses to overwrite an existing `.dat` unless run with `--update`. Run it once.
- [ ] **Step 3: Write `test/golden.test.js`.** It has one `test()` per fixture, named `golden: <REPORT>`, with these assertions:

```js
assert.deepEqual(result.errors, []);
assert.equal(result.filename, fixture.expectedFilename);
assert.equal(result.text, fs.readFileSync(expectedPath, "utf8"));   // exact string, incl. \r\n
assert.equal(/(^|[^\r])\n/.test(result.text), false);                // no bare LF
assert.equal(result.text.split("\r\n").includes(""), false);          // no blank lines
```

The golden files are a test artifact compared as strings. This test does not decide the DAT's on-disk encoding, which stays whatever the app does today.

- [ ] **Step 4: Inspect the outputs.** Open 3 of the `.dat` files and check them by hand against the structure the existing `converter.test.js` asserts: H/D/C records, `MM/YYYY` dates, 2-decimal amounts. Record this check in the commit message.
- [ ] **Step 5: Run.** `npm test`. Expected: 100 + N tests, 0 failures.
- [ ] **Step 6: Commit.** `test: pin DAT output with golden reconciliation fixtures`

### Task 2: Switch to ES modules and bundle the browser code (still JS)

The only task that changes how code loads. Function bodies stay the same. Only imports, exports and wrappers change.

**Files:**
- Modify: `package.json`: add `"type": "module"`, `"engines"`, and the scripts `"build:client": "esbuild client/main.js --bundle --format=iife --target=es2022 --sourcemap --outfile=public/build/app.js"`, `"prestart": "npm run build:client"` and `"pretest": "npm run build:client"`
- Create: `shared/` and move into it `converter.js`, `source-adapters.js`, `sap-withholding.js`, `ui-helpers.js`, `agent-autofill.js` and `atc-reference.js`. Remove the UMD wrapper and use named `export`. These files are used by both server and browser.
- Create: `server/` and move into it `server.js`, `auth.js`, `audit.js`, `entities.js`, `history.js` and `sap-connector.js`. Change `require` to `import` and `module.exports` to `export`, `__dirname` to `import.meta.dirname`, and `require.main === module` to `import.meta.main`.
- Create: `client/` and move into it `app.js`, `auth-client.js` and `history-client.js`. Remove the IIFE wrappers. Replace each `window.DatX` with an import. `auth-client.js` exports what `window.DatAuth` held, and `history-client.js` exports what `window.DatHistory` held.
- Create: `client/main.js`, which imports the three client modules in the current `<script>` order (auth → history → app).
- Modify: `index.html:10-19`: keep `/vendor/xlsx.full.min.js` and replace the other nine tags with `<script defer src="/build/app.js"></script>`.
- Modify: `server/server.js:16-31`: the static map serves `/build/app.js` (and `.map`) from `public/build/` and drops the old per-file entries. Project root becomes `path.resolve(import.meta.dirname, "..")`.
- Modify: `scripts/generate-atc-reference.js`: switch to ESM and write `shared/atc-reference.js` with `export const ...`.
- Modify: `.gitignore`: add `public/build/`
- Modify: every `test/*.test.js`: switch to `import` and the new paths. In `app-source.test.js`, read `client/app.js` and first `assert.ok(fs.existsSync(p))`.
- Create: `test/bundle.test.js`
- Modify: `README.md`: update the run instructions and the file layout.

**Interfaces:**
- Produces: the module paths `shared/converter.js` (same 18 named exports as `converter.js:1830`), `server/server.js` (`export function createServer(opts)`), and the other modules keeping their current export names.

- [ ] **Step 1: Write `test/bundle.test.js`.** It needs these tests:
  - `bundle exists, is under 600 KB, and does not embed SheetJS`: `statSync("public/build/app.js").size < 600_000` and the bundle text does not match `/SheetJS/`.
  - `client sources have no window.Dat globals`: a recursive read of `client/` finds zero matches for `/window\.Dat/`.
  - `schemas resolve when cwd is not the project root`: `process.chdir(os.tmpdir())`, start `createServer({})`, `GET /schemas/2550M.schema.json`, expect 200. Restore cwd in `t.after`.
- [ ] **Step 2: Run it.** `node --test test/bundle.test.js`. Expected: FAIL (no bundle, no `client/`).
- [ ] **Step 3: Do the moves and edits listed under Files.** Use `git mv` so history follows each file. In the browser, `XLSX` stays a global read as `globalThis.XLSX`. Do not import `xlsx` anywhere under `client/` or `shared/`.
- [ ] **Step 4: Run.** `npm install -D esbuild && npm test`. Expected: every test passes, the golden tests included.
- [ ] **Step 5: Smoke-test in the browser.** Run `npm start`, open the app, sign in, convert one golden fixture's data entered as an `.xlsx` file, and download the DAT. It must be byte-equal to `test/golden/expected/<REPORT>.dat` (`cmp`). Also check the browser console for errors on login, history and export.
- [ ] **Step 6: Commit.** `refactor: convert to ES modules and bundle browser code with esbuild`

### Task 3: TypeScript tooling and shared domain types

**Files:**
- Create: `tsconfig.json`
- Create: `shared/types.ts`
- Modify: `package.json`: add the devDependencies `typescript` and `@types/node`, and the script `"typecheck": "tsc"`
- Modify: `package.json` `build:client`: entry stays `client/main.js` for now. esbuild accepts `.ts` later without config changes.

**Interfaces:**
- Produces (`shared/types.ts`, all `export type`):
  - `AgentInfo = { tin: string; branch: string; rdo: string; name: string }`
  - `Cell = string | number | boolean | Date | null | undefined`
  - `BuildDatInput = { headers: string[]; rows: Cell[][]; rowNumbers?: number[]; reportType: string; period: string; agent: AgentInfo }`
  - `BuildDatResult = { errors: string[]; filename: string; text: string; detailCount?: number; columns?: Record<string, number>; missingColumns?: string[] }`. Confirm the optional fields against every `return` in `buildDat` (`converter.js:1195-1436`). The type must describe what the code returns. Do not change the code to fit the type.
  - `ReportDefinition`, derived from the shape of the `REPORTS` entries at `converter.js:10-280`.

- [ ] **Step 1: Write `tsconfig.json`.** Use exactly these `compilerOptions`: `"target": "es2024"`, `"module": "nodenext"`, `"moduleResolution": "nodenext"`, `"strict": true`, `"noEmit": true`, `"allowJs": true`, `"checkJs": false`, `"erasableSyntaxOnly": true`, `"verbatimModuleSyntax": true`, `"allowImportingTsExtensions": true`, `"noUncheckedIndexedAccess": true`, `"skipLibCheck": true`, `"lib": ["es2024", "dom", "dom.iterable"]`, `"types": ["node"]`. `"include": ["shared", "server", "client", "scripts", "test"]`.
- [ ] **Step 2: Write `shared/types.ts`** with the types listed above.
- [ ] **Step 3: Run.** `npm install -D typescript @types/node && npm run typecheck && npm test`. Expected: tsc exits 0 and every test passes.
- [ ] **Step 4: Commit.** `build: add TypeScript type-checking and shared domain types`

### Task 4: Convert `shared/` to TypeScript

The DAT logic lives here, so this is where a type-driven edit is most likely to change output.

**Files:**
- Rename (`git mv`): `shared/*.js` to `shared/*.ts`, and update every importer's specifier to `.ts`
- Create: `shared/xlsx-global.d.ts`: `declare global { var XLSX: typeof import("xlsx") }`
- Modify: `test/golden/fixtures/`: add `<REPORT>-blanks.json` for every report type, where every optional column is blank in at least one row (Review Focus 4). Capture its expected `.dat` with `scripts/capture-golden.js` **before** renaming any file in this task.

**Interfaces:**
- Consumes: `shared/types.ts` (Task 3).
- Produces: `buildDat(input: BuildDatInput): BuildDatResult`, `parsePeriod(value: string): { year: number; month: number } | null`, and the other exports with the same names. Each signature describes the current behavior.

- [ ] **Step 1: Capture the blank-cell fixtures** on the unchanged JS. Run `npm test` and confirm it passes.
- [ ] **Step 2: Rename the files and add types in this order:** `atc-reference.ts` → `converter.ts` → `source-adapters.ts` → `sap-withholding.ts` → `ui-helpers.ts` → `agent-autofill.ts`. Run `npm run typecheck && npm test` after each file. Fix type errors with types (narrowing, annotations, `unknown` + guards). If a fix would need a change in runtime logic, stop and list it in the task report instead of making it. Non-null `!` is allowed only where a comment states the invariant.
- [ ] **Step 3: Run.** `npm run typecheck && npm test`. Expected: 0 errors, all golden tests (original and `-blanks`) byte-equal.
- [ ] **Step 4: Commit.** `refactor: type shared conversion modules`

### Task 5: Convert `server/` to TypeScript

**Files:**
- Rename: `server/*.js` to `server/*.ts`
- Modify: `package.json`: `"start": "node server/server.ts"` and `"start:dev": "node --env-file-if-exists=.env server/server.ts"`

**Interfaces:**
- Consumes: `shared/*.ts` (Task 4).
- Produces: `createServer(options: ServerOptions): http.Server`, `createAuthStore(...)`, `createAuditStore(...)`, `createEntityStore(...)`, `createConversionHistoryStore(...)` and `createSapConnector(...)`. Each `ServerOptions` / store-options type is exported from its module. `ConnectorError` and `HistoryError` stay `class` (allowed; only parameter properties are banned).

- [ ] **Step 1: Rename the files and add types** in dependency order: `audit` → `auth` → `entities` → `history` → `sap-connector` → `server`. Run `npm run typecheck && npm test` after each file.
- [ ] **Step 2: Run.** `npm start` with no `.env`. The server starts and `GET /` returns 200.
- [ ] **Step 3: Commit.** `refactor: type server modules`

### Task 6: Convert `client/`, `scripts/` and tests to TypeScript, and make the type-check strict everywhere

**Files:**
- Rename: `client/*.js` to `client/*.ts` (entry `client/main.ts`), `scripts/*.js` to `scripts/*.ts`, `test/*.test.js` to `test/*.test.ts`
- Modify: `package.json`: `build:client` entry becomes `client/main.ts`. `test` stays `node --test`, because Node 24's default test glob includes `**/*.test.ts`. Confirm this by counting tests in the output.
- Modify: `tsconfig.json`: `"allowJs": false`
- Modify: `test/app-source.test.ts`: read `client/app.ts`
- Modify: `README.md` and `AGENTS.md` §2.3: the language is TypeScript, `npm run typecheck` is required before declaring work done.

- [ ] **Step 1: Rename the files and add types to the client modules.** DOM lookups get explicit element types (`querySelector<HTMLInputElement>`). A null result throws with the selector in the message. It is not silenced with `!`.
- [ ] **Step 2: Rename the scripts and tests.** Run `npm run typecheck && npm test`. Expected: tsc 0 errors, and the test count equals the count after Task 4. A drop in count means the glob missed a file.
- [ ] **Step 3: Repeat the browser smoke test from Task 2 Step 5** (convert, download, `cmp` against golden, clean console).
- [ ] **Step 4: Check that no JS source remains.** `git ls-files '*.js' | grep -v '^node_modules/\|^Datfile validator/\|^.claude/'` prints nothing except files intentionally left out of the migration. List those in the report.
- [ ] **Step 5: Commit.** `refactor: complete TypeScript migration for client, scripts and tests`

---

**Out of scope (flag, don't do):** `Datfile validator/` (a separate tool), the `.claude/skills` Python scripts, and any change to BIR field mappings. Fixing a type error that exposes a real mapping bug is a separate, reviewed task under AGENTS.md §4.
