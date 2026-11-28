# Security Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the security findings from review DEV-2026-004 and the open Phase 7.5 items so the standalone converter is safe to release before CoreSeed takes over identity.

**Architecture:** All changes stay inside the existing plain-Node `http` server and the JSON-file stores. Request-level guards (Origin check, rate limiting) sit in `server.js` before route handling. Policy lives in the stores (`auth.js`, `audit.js`), so it also holds for callers other than HTTP. One new module, `rate-limit.js`. No new npm dependencies.

**Tech Stack:** Node.js 24 (`node:http`, `node:crypto` incl. `crypto.argon2`), `node:test`, browser JS (no build step).

**Spec:** `Documentation/DAT Converter - Security & Technical Design Review Change Log_11252026.docx` (findings SA-01 … SA-15, TD-01), `Milestones.md` §7.5, `AGENTS.md` §10.

## Global Constraints

- No new runtime dependencies (`package.json` `dependencies` stays `xlsx` only).
- Never write TINs, payee names, addresses or source-row values to the audit trail, console or disk logs (AGENTS.md §10).
- Every new configuration knob is an environment variable with a safe default; defaults must be the secure option.
- Error responses keep the existing shape `{ "error": "<message>" }`.
- Existing tests must keep passing, except where a task below states that a test's expectation changes because the old behaviour was the vulnerability.
- `createServer(authStore, auditStore, sapConnector, entityStore, options = {})` — a 5th `options` argument is added in Task 1 and extended by later tasks; each option falls back to its environment variable when omitted.
- Run tests with `npm test` (Node 24). Baseline on 2026-11-27: 87/87 pass on Node 24.21.0.

## Security Recommendations (what this plan adds, in priority order)

| # | Recommendation | Finding | Task |
|---|---|---|---|
| 1 | Public registration must not set a role; close self-registration after the first account | SA-01, SA-02 | 1 |
| 2 | Never return a recovery token to an unauthenticated caller; administrators issue tokens | SA-04, SA-06 | 2 |
| 3 | Check the password before the disabled flag; audit every failed sign-in; don't store typed emails of unknown accounts | SA-03, SA-11 | 3 |
| 4 | Rate-limit sign-in, registration and recovery; lock an account after repeated failures | SA-14 | 4 |
| 5 | Origin / `Sec-Fetch-Site` check and mandatory JSON content type on state-changing requests (CSRF) | §7.5 | 5 |
| 6 | Enforce Auditor restrictions on the server; validate client-posted audit fields | SA-08, SA-10, SA-12 | 6 |
| 7 | Tamper-evident audit trail (hash chain), archive instead of discard, refuse to start on a corrupt file | SA-13 | 7 |
| 8 | Administrator safeguards: no self-demotion/self-disable, never remove the last active Administrator | SA-07 | 8 |
| 9 | Session idle timeout and pruning of expired sessions | SA-05 | 9 |
| 10 | Production guardrails: refuse weak Argon2 settings, HSTS and extra headers, `engines` pin, `npm audit` script | SA-15, TD-01, §7.5 | 10 |
| 11 | Browser-side upload size limit and CSV formula-injection protection | §3, §10 | 11 |

**Recommended but out of scope here (belong to Phase 7 / operations):** MFA and SSO (delegated to CoreSeed identity); encryption at rest for `data/entities.json` (moves to CoreSeed storage); TLS termination at the reverse proxy; secret rotation for `SAP_BIR_API_CLIENT_SECRET`; incident-response runbook; off-host backup of the audit archive; tracking SheetJS advisories manually (the CDN tarball is not covered by `npm audit`).

## Review Focus

- Deployment behind a reverse proxy: every request arrives from `127.0.0.1`, so a per-IP limit must not lock out all users — Task 4 keys lockout on the account and only trusts `X-Forwarded-For` when `DAT_TRUST_PROXY=1`; test `per-IP limit uses X-Forwarded-For only when trusted`.
- Existing `data/audit.json` written before the hash chain: start-up must accept it and the chain check must report legacy entries as unverified, not broken — Task 7 test `legacy entries without hash do not break verification`.
- Existing `data/users.json` with a single admin: the last-admin guard must not block that admin from changing other users — Task 8 test `admin can change another user's role when they are the only admin`.
- Negative amounts in the reconciliation CSV (`-1234.50`) must not be prefixed by the formula-injection guard — Task 11 test `toCsv leaves negative numbers unchanged`.
- Logout from the existing browser client sends no `Content-Type`; it must keep working after Task 5 — Task 5 updates `auth-client.js` and tests `logout with JSON content type succeeds`.

---

### Task 1: Lock down public registration (SA-01, SA-02)

**Files:**
- Modify: `server.js` (`createServer` signature, `/api/register` branch)
- Modify: `auth.js` (`register`)
- Modify: `test/auth.test.js` (second user is now created by the admin)
- Create: `test/security.test.js`

**Interfaces:**
- Produces: `createServer(authStore, auditStore, sapConnector, entityStore, options = {})` with `options.allowSelfRegistration: boolean` (default `process.env.DAT_ALLOW_SELF_REGISTRATION === "1"`).
- Produces: `AuthStore.register({ name, email, password, role })` unchanged signature; HTTP `/api/register` calls it with `{ name, email, password }` only.
- Produces: `test/security.test.js` helper `startServer(t, options) -> { baseUrl, store, audit, post(url, body, cookie, headers), get(url, cookie), patch(url, body, cookie) }` that creates temp-dir stores like `auth.test.js` does. Later tasks add tests to this file.

- [ ] **Step 1: Write the failing tests** in `test/security.test.js`:
  - `public registration ignores a role field`: on an empty store, register admin; with `allowSelfRegistration: true`, `POST /api/register {name, email:"x@example.com", password:"Password!12345", role:"admin"}` → 201 and `user.role === "standard"`.
  - `public registration is closed once an account exists`: default options; first register → 201; second → 403 with `error === "Self-registration is disabled. Ask an administrator to create your account."`.
- [ ] **Step 2: Run** `node --test test/security.test.js` — Expected: both FAIL (role is `admin`; second registration is 201).
- [ ] **Step 3: Implement.** In `/api/register`: if `store.users.size > 0 && !allowSelfRegistration` → 403 with the message above (audit `REGISTRATION_BLOCKED`, `status: "FAILED"`, no email). Pass `{ name: body.name, email: body.email, password: body.password }` to `store.register`. First-account bootstrap still becomes `admin`. In `test/auth.test.js` section 3, create the standard user through `POST /api/admin/users` with `adminCookie` and obtain `userCookie` by `POST /api/login`.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix(auth): public registration cannot assign roles and closes after first account (SA-01)"`

### Task 2: Administrator-issued recovery tokens (SA-04, SA-06)

**Files:**
- Modify: `auth.js` (`requestRecovery`, new `issueRecoveryToken`)
- Modify: `server.js` (`/api/auth/recover-request`, new admin route)
- Modify: `auth-client.js` (recover screen, admin users table), `index.html` (field hint text)
- Modify: `test/auth.test.js` (recovery section), Test: `test/security.test.js`

**Interfaces:**
- Produces: `AuthStore.requestRecovery(email) -> Promise<{ ok: true, message: string }>` — never contains `token`, identical for existing, unknown and disabled accounts; writes nothing to `users.json`.
- Produces: `AuthStore.issueRecoveryToken(userId) -> Promise<{ token: string, expiresAt: string /* ISO */ }>`; 404 unknown user, 409 disabled user. Token: `randomBytes(24).toString("hex")`, 15-minute expiry, stored hashed (reuse `recoveryTokenHash` / `recoveryExpiresAt`).
- Produces: `POST /api/admin/users/:id/recovery-token` (admin only) → 200 `{ token, expiresAt }`; audit `ADMIN_ISSUE_RECOVERY` with `details: "Issued recovery token for user <id>"`.
- `resetPasswordWithRecovery` unchanged.

- [ ] **Step 1: Write failing tests:**
  - `recovery request never returns a token`: responses for an existing and an unknown email are deep-equal and have no `token` key.
  - `admin-issued token resets the password`: admin calls the new route, user resets with it via `/api/auth/recover-reset`, then logs in with the new password → 200.
  - `standard user cannot issue recovery tokens` → 403.
- [ ] **Step 2: Run** `node --test test/security.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement** the store and route changes. Message text: `"If an account exists, your administrator has been notified. Ask them for a recovery token."` Audit `RECOVERY_REQUESTED` stores `userEmail` only when the account exists (see Task 3 rule). In `auth-client.js`, remove the `showInfo("Token generated …")` path and show the response message; add an "Issue recovery token" button per row in the admin users table that calls the route and shows the token once in the existing admin message area. Update the hint in `index.html:83` to "Get a recovery token from your administrator." Update `test/auth.test.js` recovery section to obtain the token via the admin route.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix(auth): recovery tokens are issued by administrators only (SA-04)"`

### Task 3: Sign-in ordering and failed-login auditing (SA-03, SA-11)

**Files:**
- Modify: `auth.js` (`login`), `server.js` (`/api/login`, `/api/auth/recover-request`)
- Test: `test/security.test.js`

**Interfaces:**
- Produces: `AuthStore.login({ email, password }) -> Promise<{ user } | { failure: "invalid" | "disabled", userId?: string }>`. (Return shape changes from `user|null`; `server.js` is the only caller — check with `grep -n "store.login\|\.login(" *.js test/*.js`.)

- [ ] **Step 1: Write failing tests:**
  - `disabled account with wrong password gets the generic 401`: → 401 `"Email or password is incorrect."`; an audit `LOGIN_FAILED` entry exists.
  - `disabled account with correct password gets 403 and an audit entry`: → 403; audit `LOGIN_FAILED` with `details: "Account disabled"`.
  - `failed login for an unknown account does not store the typed email`: newest `LOGIN_FAILED` entry has `userEmail === null` and `details === "Unknown account"`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** Verify the password first (dummy hash for unknown accounts stays), then check `status === "disabled"`. Server maps `invalid` → 401, `disabled` → 403 `"This account has been disabled. Please contact an administrator."`; both write `LOGIN_FAILED` with `userId` when known and `userEmail` only for existing accounts.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix(auth): check password before disabled status and audit all failed sign-ins (SA-03, SA-11)"`

### Task 4: Rate limiting and account lockout (SA-14)

**Files:**
- Create: `rate-limit.js`, `test/rate-limit.test.js`
- Modify: `server.js`
- Test: `test/security.test.js`

**Interfaces:**
- Produces: `createRateLimiter({ windowMs: number, max: number, now?: () => number, maxKeys?: number = 10000 }) -> { hit(key: string): { allowed: boolean, retryAfterSeconds: number }, check(key: string): { allowed: boolean, retryAfterSeconds: number }, reset(key: string): void, size(): number }`. Fixed window per key; `hit` counts, `check` only reads (used for the account lock before verifying a password; `hit` on the account key only after a failed login). Expired keys pruned on `hit`; when `maxKeys` is reached the oldest key is evicted.
- Produces: `options.rateLimits` in `createServer` (for tests), default:
  - `ip`: 30 requests / 15 min per client IP across `/api/login`, `/api/register`, `/api/auth/recover-request`, `/api/auth/recover-reset`.
  - `account`: 5 failed logins / 15 min per normalised email; `reset` on successful login.
- Produces: `clientIp(request, trustProxy) -> string` in `server.js`; uses the last `X-Forwarded-For` entry only when `options.trustProxy` (default `process.env.DAT_TRUST_PROXY === "1"`), otherwise `request.socket.remoteAddress`.

- [ ] **Step 1: Write failing unit tests** in `test/rate-limit.test.js`: `allows max hits then blocks with retryAfterSeconds > 0`; `window expiry allows again` (inject `now`); `reset clears a key`; `evicts oldest key at maxKeys`.
- [ ] **Step 2: Write failing HTTP tests** in `test/security.test.js` (use `rateLimits: { ip: {windowMs: 60000, max: 100}, account: {windowMs: 60000, max: 3} }`): `fourth failed login for one account returns 429 with Retry-After`; `correct password is also refused while locked`; `per-IP limit uses X-Forwarded-For only when trusted`.
- [ ] **Step 3: Run** `node --test test/rate-limit.test.js test/security.test.js` — Expected: FAIL (module missing).
- [ ] **Step 4: Implement.** 429 body `{ error: "Too many attempts. Try again in N minutes." }` with `Retry-After` header; audit `LOGIN_THROTTLED` (`status: "FAILED"`, no email for unknown accounts).
- [ ] **Step 5: Run** `npm test` — Expected: all PASS.
- [ ] **Step 6: Commit** `git commit -m "feat(security): rate-limit auth endpoints and lock accounts after repeated failures (SA-14)"`

### Task 5: CSRF defence — Origin and content-type checks (§7.5)

**Files:**
- Modify: `server.js` (`handleApiRequest` entry), `auth-client.js:210` (logout fetch)
- Test: `test/security.test.js`

**Interfaces:**
- Produces: `checkStateChangingRequest(request, allowedOrigins: string[]) -> null | { status: number, error: string }` in `server.js`, applied to every `/api/` request whose method is not `GET`/`HEAD`. Rules, in order:
  1. `Sec-Fetch-Site` present and equal to `cross-site` → 403 `"Cross-site requests are not allowed."`
  2. `Origin` present and not equal to `http://<Host>`, `https://<Host>` or an entry of `allowedOrigins` → 403 same message.
  3. `Content-Type` not starting with `application/json` → 415 `"Content-Type must be application/json."`
- `options.allowedOrigins` default: `(process.env.DAT_ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean)`.
- The two existing per-route 415 checks (SAP pull, entities) become redundant — remove them.

- [ ] **Step 1: Write failing tests:** `POST with foreign Origin is refused` (403); `POST with Sec-Fetch-Site cross-site is refused` (403); `POST without JSON content type is refused` (415); `same-origin POST succeeds`; `logout with JSON content type succeeds`.
- [ ] **Step 2: Run** — Expected: first three FAIL.
- [ ] **Step 3: Implement**; add `headers: { "Content-Type": "application/json" }, body: "{}"` to the logout fetch in `auth-client.js`. Confirm with `grep -nE 'method: "(POST|PATCH|DELETE)"' -A1 app.js auth-client.js` that every state-changing fetch sends the JSON content type.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(security): reject cross-site and non-JSON state-changing requests"`

### Task 6: Server-side Auditor restriction and audit input validation (SA-08, SA-10, SA-12)

**Files:**
- Modify: `server.js` (`/api/audit/conversion`, `/api/user/recent-exports`), `audit.js` (`getLogs`)
- Test: `test/security.test.js`

**Interfaces:**
- Produces: `AuditStore.getLogs({ limit, userId, action })` — new optional `action` filter applied before `limit`.
- Validation for `POST /api/audit/conversion` (400 `{ error }` on failure, nothing stored):
  - `reportType` matches `/^[A-Z0-9-]{1,12}$/`
  - `status` is `"SUCCESS"` or `"FAILED"` (no default)
  - `details` is absent or matches `/^sourceMode=(data-only|bir-report|sql-json|sap-pull)(; (reconciliation failed|preflight blocked))?$/` (the exact strings `app.js` sends at lines 758, 779, 815, 1434)

- [ ] **Step 1: Write failing tests:** `auditor cannot post conversion audit entries` (403); `auditor cannot read recent exports` (403); `conversion details containing free text are rejected` (details `"TIN 123456789 JUAN DELA CRUZ"` → 400, audit length unchanged); `recent exports returns the latest 20 conversions even after 25 other events`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** with `requireAuth(request, store, ["admin", "standard"])` on both routes and `getLogs({ userId, action: "CONVERSION", limit: 20 })`.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix(audit): enforce auditor limits server-side and validate client audit fields (SA-08, SA-10)"`

### Task 7: Tamper-evident, append-preserving audit trail (SA-13)

**Files:**
- Modify: `audit.js`, `server.js` (`/api/admin/system-status`)
- Test: `test/audit.test.js` (create)

**Interfaces:**
- Each new entry gains `prevHash: string | null` and `hash: string`, where `hash = sha256hex(prevHash + "\n" + JSON.stringify(entryWithoutHash))` and `entryWithoutHash` has keys in the fixed order `id, timestamp, userId, userEmail, action, reportType, recordCounts, controlTotals, status, details, prevHash`. `prevHash` is the `hash` of the newest entry before it (or `null` if none has a hash).
- Produces: `AuditStore.verifyChain() -> { ok: boolean, checked: number, legacy: number, brokenAt: string | null /* entry id */ }`. Entries without `hash` (written before this change) count as `legacy` and are skipped.
- Retention: when `logs.length > 2000`, the oldest entries are appended (one JSON object per line) to `<filePath>.archive.jsonl` before they are removed from `audit.json`.
- `initialize()` throws `Error("The audit log file is not valid JSON: <path>")` instead of starting with an empty log.
- `/api/admin/system-status` adds `auditChain: verifyChain()`.

- [ ] **Step 1: Write failing tests:** `entries are hash-chained and verify`; `editing a stored entry breaks verification at that entry`; `legacy entries without hash do not break verification`; `overflow entries are archived, not discarded` (insert 2005, archive has 5 lines); `corrupt audit file stops initialization`.
- [ ] **Step 2: Run** `node --test test/audit.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement.** Archive append happens inside the same `serialize` operation, before `persist()`.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(audit): hash-chain audit entries and archive instead of discarding (SA-13)"`

### Task 8: Administrator safeguards (SA-07)

**Files:**
- Modify: `auth.js` (`updateUserRole`, `setUserStatus`), `server.js` (PATCH `/api/admin/users/:id`)
- Test: `test/security.test.js`

**Interfaces:**
- Produces: `updateUserRole(userId, newRole, actorId)` and `setUserStatus(userId, status, actorId)`. Both throw `statusCode 409`:
  - when `userId === actorId`: `"You cannot change your own role or status."`
  - when the change would leave zero users with `role === "admin" && status === "active"`: `"At least one active Administrator is required."`

- [ ] **Step 1: Write failing tests:** `admin cannot demote themselves` (409); `admin cannot disable themselves` (409); `last active admin cannot be demoted by another path` (second admin disabled, then attempt to demote the remaining one via the other → 409); `admin can change another user's role when they are the only admin` (200).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**; server passes `admin.id` as `actorId`.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix(admin): prevent self-demotion and removal of the last administrator (SA-07)"`

### Task 9: Session idle timeout and pruning (SA-05)

**Files:**
- Modify: `auth.js` (`createSession`, `getSession`), `README.md` (configuration list)
- Test: `test/security.test.js` or `test/auth-session.test.js` (create; store-level, no HTTP)

**Interfaces:**
- Produces: exported `SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_MS) || 30 * 60 * 1000`. Session record gains `lastSeenAt`. `getSession` returns `null` and deletes the session when `now - lastSeenAt > SESSION_IDLE_MS` or past `expiresAt` (absolute 8 h stays); otherwise updates `lastSeenAt`.
- `createSession` deletes all expired or idle sessions before adding the new one.
- For testability, `createAuthStore(filePath, { now = Date.now, idleMs = SESSION_IDLE_MS } = {})`.

- [ ] **Step 1: Write failing tests:** `session expires after idle period` (inject `now`); `activity extends the idle window`; `createSession prunes expired sessions` (`store.sessions.size` drops).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**; document `SESSION_IDLE_MS` in README next to `SESSION_TTL_MS`.
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(auth): add session idle timeout and prune expired sessions"`

### Task 10: Production guardrails and headers (SA-15, TD-01, §7.5)

**Files:**
- Modify: `auth.js`, `server.js` (`writeSecurityHeaders`, static 404/500 paths, start-up block), `package.json`, `README.md`
- Test: `test/security.test.js`

**Interfaces:**
- Produces: `assertProductionHashSettings(env = process.env)` exported from `auth.js`; when `env.NODE_ENV === "production"` it throws if `env.DAT_TEST_FAST_HASH === "1"`, or `ARGON2_MEMORY` is set below `65536`, or `ARGON2_PASSES` is set below `3`. Called first in the `require.main === module` block; on throw, log the message (no secrets) and set `process.exitCode = 1`.
- `writeSecurityHeaders` adds: `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `X-Frame-Options: DENY`, and when `NODE_ENV === "production"` `Strict-Transport-Security: max-age=31536000; includeSubDomains`. Called on static 404 and 500 responses too.
- `package.json`: `"engines": { "node": ">=24" }`, script `"audit:deps": "npm audit --omit=dev"`. (Exact minimum minor version for `crypto.argon2` is open item V-01; keep `>=24` until confirmed.)

- [ ] **Step 1: Write failing tests:** `production refuses fast test hashing` (`assert.throws(() => assertProductionHashSettings({ NODE_ENV: "production", DAT_TEST_FAST_HASH: "1" }))`); `production refuses ARGON2_MEMORY below 64 MiB`; `non-production allows fast hashing` (no throw); `404 responses carry security headers` (`GET /nope` has `x-content-type-options: nosniff` and `permissions-policy`).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement**; README: replace "Node.js 18 or later" with "Node.js 24 or later", list `DAT_ALLOW_SELF_REGISTRATION`, `DAT_TRUST_PROXY`, `DAT_ALLOWED_ORIGINS`, `SESSION_IDLE_MS`.
- [ ] **Step 4: Run** `npm test` and `npm run audit:deps` — Expected: tests PASS; record the audit output in the completion report (do not fail the task on advisories, report them).
- [ ] **Step 5: Commit** `git commit -m "feat(security): production guardrails, extra headers and Node 24 engines pin (SA-15, TD-01)"`

### Task 11: Browser upload limit and CSV formula-injection guard

**Files:**
- Modify: `app.js` (file handler near line 498), `ui-helpers.js` (`toCsv`)
- Test: `test/ui-helpers.test.js`, `test/app-source.test.js`

**Interfaces:**
- Produces: `MAX_UPLOAD_BYTES = 25 * 1024 * 1024` in `app.js`; files larger are refused before `file.arrayBuffer()` with `showError("This workbook is larger than 25 MB. Split it or remove unused sheets.")`.
- `toCsv` escape: if a string value starts with `=`, `+`, `-`, `@`, tab or CR and does **not** match `/^[-+]?\d[\d,]*(\.\d+)?$/`, prefix it with `'` before quoting.

- [ ] **Step 1: Write failing tests** in `test/ui-helpers.test.js`: `toCsv neutralises formula-leading text` (`[["=HYPERLINK(\"x\")"]]` → `"'=HYPERLINK(""x"")"\r\n`); `toCsv leaves negative numbers unchanged` (`[["-1234.50", -5]]` → `-1234.50,-5\r\n`). In `test/app-source.test.js` (it inspects `app.js` source): assert `app.js` contains `MAX_UPLOAD_BYTES` and the size check appears before `file.arrayBuffer()`.
- [ ] **Step 2: Run** `node --test test/ui-helpers.test.js test/app-source.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(ui): cap workbook upload size and guard CSV export against formula injection"`

### Task 12: Close-out — docs and completion report

**Files:**
- Modify: `Milestones.md` (§7.5 tick CSRF/Origin, rate limits, headers, dependency scanning script; add a Phase 1 note listing SA-01…SA-15 fixes), `README.md`

- [ ] **Step 1:** Run `npm test`; Expected: all PASS, count = 87 + new tests.
- [ ] **Step 2:** Manual check against a local server (`npm start`): register a second account → 403; recover-request response has no token; 6 wrong passwords → 429; `curl -X POST -H "Origin: https://evil.example" -H "Content-Type: application/json" http://127.0.0.1:3000/api/logout` → 403.
- [ ] **Step 3:** Update `Milestones.md` and commit `git commit -m "docs: record security hardening status"`.
- [ ] **Step 4:** Produce the AGENTS.md §11 completion report. No DAT output logic changes in this plan, so DAT reconciliation is "not affected — regression suite only"; classify accordingly.
