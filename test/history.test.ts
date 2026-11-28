import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createConversionHistoryStore, HistoryError } from "../server/history.ts";
import { createAuthStore } from "../server/auth.ts";
import { createAuditStore } from "../server/audit.ts";
import { createServer, type SapBundle } from "../server/server.ts";
import type { BuildDatResult } from "../shared/types.ts";
import { buildDat } from "../shared/converter.ts";
import { datFileFacts } from "../shared/ui-helpers.ts";

const AGENT = { tin: "987654321", branch: "3333", rdo: "143", name: "CONDE CRISTINA MONDELO" };
const PAYEE_TIN = "123456789";

function sha256(text: string | Buffer) {
  return createHash("sha256").update(text).digest("hex");
}

function sampleDat() {
  return buildDat({
    headers: ["Reporting Month", "Vendor TIN", "Branch Code", "Company Name", "Last Name",
      "First Name", "Middle Name", "ATC", "Income Payment", "Tax Rate", "Tax Amount"],
    rows: [["2024-03-01", PAYEE_TIN, "0001", "TEST, COMPANY", "ONE", "ALEX", "B", "WC158", 1250, 5, 62.5]],
    reportType: "1600VT",
    period: "2024-03",
    agent: AGENT
  });
}

function successBody(result: BuildDatResult, overrides: Record<string, unknown> = {}) {
  const facts = datFileFacts(result.text);
  return {
    sourceMode: "data-only",
    reportType: "1600VT",
    period: "2024-03",
    outcome: "SUCCESS",
    recordCounts: { totalRows: 1, validRecords: 1, errorCount: 0 },
    controlTotals: { income_payment: 1250, tax_withheld: 62.5 },
    reconciliation: { sourceRecords: 1, datDetailRecords: result.detailCount, recordsMatch: true },
    datFile: { sha256: sha256(result.text), bytes: Buffer.byteLength(result.text), ...facts },
    source: { sha256: sha256("workbook bytes"), worksheetName: "MAP" },
    subject: { agentTin: AGENT.tin, agentBranch: AGENT.branch },
    ...overrides
  };
}

async function tempStore(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-history-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "conversion-history.json");
  const store = createConversionHistoryStore(filePath);
  await store.initialize();
  return { store, filePath, directory };
}

const ADMIN = { id: "u-admin", email: "admin@example.com", role: "admin" };
const STANDARD = { id: "u-std", email: "std@example.com", role: "standard" };

test("records SUCCESS, FAILED and BLOCKED attempts with a Doc Control No. only on success", async (t) => {
  const { store } = await tempStore(t);
  const result = sampleDat();
  const ok = await store.record(successBody(result), STANDARD);
  const failed = await store.record({
    sourceMode: "sql-json", reportType: "1601EQ", period: "2024-03",
    outcome: "FAILED", reasonCategory: "CONVERSION_ERROR",
    recordCounts: { totalRows: 3, validRecords: 0, errorCount: 2 }
  }, STANDARD);
  const blocked = await store.record({
    sourceMode: "sap-pull", reportType: "2550Q", period: "2024-03",
    outcome: "BLOCKED", reasonCategory: "RECONCILIATION_MISMATCH",
    source: { connectionName: "SAP UAT", from: "2024-01-01", to: "2024-03-31", documentCount: 4 }
  }, ADMIN);

  assert.equal(store.records.length, 3);
  // Invariant: SUCCESS records always receive a Doc Control No.
  assert.match(ok.docControlNo!, /^DCN-\d{4}-000001$/);
  assert.equal(failed.docControlNo, null);
  assert.equal(blocked.reasonCategory, "RECONCILIATION_MISMATCH");
  assert.equal(blocked.source.kind, "SAP_PULL");
  assert.deepEqual(blocked.source.dateRange, { from: "2024-01-01", to: "2024-03-31" });
  assert.equal(ok.datFile?.lineEndings, "CRLF");
  assert.equal(ok.datFile?.recordCount, 3);
  assert.equal((ok.source as { workbookSha256?: string | null }).workbookSha256, sha256("workbook bytes"));
  assert.equal("subjectKey" in ok, false);
});

test("rejects free text and invalid values instead of storing them", async (t) => {
  const { store } = await tempStore(t);
  const result = sampleDat();
  await assert.rejects(() => store.record(successBody(result, { reportType: "Juan Dela Cruz" }), STANDARD), HistoryError);
  await assert.rejects(() => store.record(successBody(result, { outcome: "BLOCKED", reasonCategory: "free text" }), STANDARD), HistoryError);
  await assert.rejects(() => store.record(successBody(result, { datFile: { sha256: "abc" } }), STANDARD), HistoryError);
  await assert.rejects(() => store.record(successBody(result, { reconciliation: null }), STANDARD), HistoryError);
  assert.equal(store.records.length, 0);
});

test("stores no payee or withholding-agent identifiers and no DAT filename", async (t) => {
  const { store, filePath } = await tempStore(t);
  const result = sampleDat();
  await store.record(successBody(result, { payeeTin: PAYEE_TIN, filename: result.filename }), STANDARD);
  const stored = await fs.readFile(filePath, "utf8");
  for (const forbidden of [PAYEE_TIN, AGENT.tin, AGENT.name, "TEST COMPANY", result.filename]) {
    assert.equal(stored.includes(forbidden), false, `history file must not contain ${forbidden}`);
  }
});

test("a later success for the same agent, form and period supersedes the earlier one", async (t) => {
  const { store } = await tempStore(t);
  const result = sampleDat();
  const first = await store.record(successBody(result), STANDARD);
  const otherAgent = await store.record(successBody(result, { subject: { agentTin: "111222333", agentBranch: "0000" } }), STANDARD);
  const failedRetry = await store.record({
    sourceMode: "data-only", reportType: "1600VT", period: "2024-03",
    outcome: "FAILED", reasonCategory: "CONVERSION_ERROR",
    subject: { agentTin: AGENT.tin, agentBranch: AGENT.branch }
  }, STANDARD);
  const second = await store.record(successBody(result), ADMIN);

  assert.equal(first.supersedes, null);
  assert.equal(otherAgent.supersedes, null);
  assert.equal(failedRetry.supersedes, null);
  assert.equal(second.supersedes, first.id);
  assert.equal(store.get(first.id)?.supersededBy, second.id);
  assert.deepEqual(store.chainFor(second.id).map((item) => item.id), [first.id, second.id]);
  // A Standard User sees only their own part of the chain.
  assert.deepEqual(store.chainFor(first.id, STANDARD.id).map((item) => item.id), [first.id]);
});

test("the hash chain verifies, and an edited record fails the chain check", async (t) => {
  const { store, filePath } = await tempStore(t);
  const result = sampleDat();
  await store.record(successBody(result), STANDARD);
  const target = await store.record(successBody(result), STANDARD);
  await store.record(successBody(result), STANDARD);
  assert.deepEqual(store.verifyChain(), { ok: true, checked: 3, brokenAt: null });

  const records = JSON.parse(await fs.readFile(filePath, "utf8"));
  records[1].recordCounts.totalRows = 999;
  await fs.writeFile(filePath, JSON.stringify(records));
  const reopened = createConversionHistoryStore(filePath);
  await reopened.initialize();
  const check = reopened.verifyChain();
  assert.equal(check.ok, false);
  assert.equal(check.brokenAt, target.id);

  // Removing a record is detected too.
  records.splice(1, 1);
  records[1].recordCounts.totalRows = 1;
  await fs.writeFile(filePath, JSON.stringify(records));
  const removed = createConversionHistoryStore(filePath);
  await removed.initialize();
  assert.equal(removed.verifyChain().ok, false);
});

test("a corrupt history file stops initialization", async (t) => {
  const { filePath } = await tempStore(t);
  await fs.writeFile(filePath, "{not json");
  const store = createConversionHistoryStore(filePath);
  await assert.rejects(() => store.initialize(), /not valid JSON/);
});

test("the supersession key survives a restart and is not stored in plain form", async (t) => {
  const { store, filePath } = await tempStore(t);
  const result = sampleDat();
  const first = await store.record(successBody(result), STANDARD);
  const reopened = createConversionHistoryStore(filePath);
  await reopened.initialize();
  const second = await reopened.record(successBody(result), STANDARD);
  assert.equal(second.supersedes, first.id);
  // Invariant: SUCCESS records always receive a Doc Control No.
  assert.match(second.docControlNo!, /-000002$/);
});

test("history reconciles one-to-one with CONVERSION audit entries", async (t) => {
  const { store } = await tempStore(t);
  const result = sampleDat();
  const a = await store.record(successBody(result), STANDARD);
  const b = await store.record(successBody(result), STANDARD);
  const audit = [
    { action: "CONVERSION", timestamp: "2000-01-01T00:00:00.000Z", details: "sourceMode=data-only" },
    { action: "CONVERSION", timestamp: a.timestamp, details: `conversionId=${a.id}; outcome=SUCCESS` },
    { action: "LOGIN", timestamp: a.timestamp }
  ];
  const partial = store.reconcileWithAudit(audit);
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.historyWithoutAudit, [b.id]);
  assert.equal(partial.legacyAuditEntries, 1);

  audit.push({ action: "CONVERSION", timestamp: b.timestamp, details: `conversionId=${b.id}; outcome=SUCCESS` });
  assert.equal(store.reconcileWithAudit(audit).ok, true);

  audit.push({ action: "CONVERSION", timestamp: b.timestamp, details: "conversionId=00000000-0000-0000-0000-000000000000" });
  assert.deepEqual(store.reconcileWithAudit(audit).auditWithoutHistory, ["00000000-0000-0000-0000-000000000000"]);
});

test("HTTP: history is written before download, scoped by role, verifiable and reconciled with the audit log", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-history-http-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const auth = createAuthStore(path.join(directory, "users.json"));
  const audit = createAuditStore(path.join(directory, "audit.json"));
  const history = createConversionHistoryStore(path.join(directory, "conversion-history.json"));
  await Promise.all([auth.initialize(), audit.initialize(), history.initialize()]);
  const server = createServer(auth, audit, { config: { configured: false } } as SapBundle, null, history);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const request = (method: string, url: string, cookie?: string | null, body?: unknown) => fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  // Invariant: callers pass only successful register/login responses, which set the session cookie.
  const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];

  const adminRes = await request("POST", "/api/register", null, { name: "Admin", email: "admin@example.com", password: "AdminPassword!123" });
  assert.equal(adminRes.status, 201);
  const adminCookie = cookieOf(adminRes);
  for (const [email, role] of [["std@example.com", "standard"], ["other@example.com", "standard"], ["auditor@example.com", "auditor"]]) {
    const created = await request("POST", "/api/admin/users", adminCookie, { name: email, email, role, password: "UserPassword!1234" });
    assert.equal(created.status, 201);
  }
  const login = async (email: string) => cookieOf(await request("POST", "/api/login", null, { email, password: "UserPassword!1234" }));
  const stdCookie = await login("std@example.com");
  const otherCookie = await login("other@example.com");
  const auditorCookie = await login("auditor@example.com");

  const result = sampleDat();
  const body = successBody(result);

  // Auditors cannot create records.
  assert.equal((await request("POST", "/api/conversions", auditorCookie, body)).status, 403);
  // Unauthenticated requests are refused.
  assert.equal((await request("POST", "/api/conversions", null, body)).status, 401);
  // The retired client-posted audit endpoint no longer writes CONVERSION entries.
  assert.equal((await request("POST", "/api/audit/conversion", stdCookie, { reportType: "1600VT" })).status, 410);

  const created = await request("POST", "/api/conversions", stdCookie, body);
  assert.equal(created.status, 201);
  const { record } = await created.json();
  assert.match(record.docControlNo, /^DCN-/);

  const blocked = await request("POST", "/api/conversions", otherCookie, {
    sourceMode: "data-only", reportType: "1600VT", period: "2024-03",
    outcome: "BLOCKED", reasonCategory: "PREFLIGHT_VALIDATION",
    recordCounts: { totalRows: 5, validRecords: 3, errorCount: 2 }
  });
  assert.equal(blocked.status, 201);

  // A failed history save blocks the download: the server answers 503 and
  // writes no audit entry for it.
  const auditBefore = audit.logs.length;
  const originalPersist = history.persist;
  history.persist = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
  const failedSave = await request("POST", "/api/conversions", stdCookie, body);
  history.persist = originalPersist;
  assert.equal(failedSave.status, 503);
  assert.match((await failedSave.json()).error, /download was blocked/);
  assert.equal(history.records.length, 2);
  assert.equal(audit.logs.length, auditBefore);

  // Role scope: Standard Users see their own records; Auditors see all.
  const own = (await (await request("GET", "/api/conversions", stdCookie)).json()).records;
  assert.deepEqual(own.map((item: { id: string }) => item.id), [record.id]);
  const all = (await (await request("GET", "/api/conversions", auditorCookie)).json()).records;
  assert.equal(all.length, 2);
  const filtered = (await (await request("GET", "/api/conversions?outcome=BLOCKED", auditorCookie)).json()).records;
  assert.deepEqual(filtered.map((item: { outcome: string }) => item.outcome), ["BLOCKED"]);
  assert.equal((await request("GET", `/api/conversions/${record.id}`, otherCookie)).status, 404);
  const detail = await (await request("GET", `/api/conversions/${record.id}`, auditorCookie)).json();
  assert.equal(detail.record.id, record.id);
  assert.equal(detail.chain.length, 1);

  // Verifying the downloaded DAT bytes finds the conversion.
  const downloadedHash = sha256(Buffer.from(result.text, "utf8"));
  const verify = await (await request("GET", `/api/conversions/verify?sha256=${downloadedHash}`, stdCookie)).json();
  assert.deepEqual(verify.matches.map((item: { id: string }) => item.id), [record.id]);
  const tampered = sha256(result.text.replace("62.50", "62.51"));
  assert.deepEqual((await (await request("GET", `/api/conversions/verify?sha256=${tampered}`, stdCookie)).json()).matches, []);
  assert.equal((await request("GET", "/api/conversions/verify?sha256=xyz", stdCookie)).status, 400);
  // Another Standard User cannot see the match.
  assert.deepEqual((await (await request("GET", `/api/conversions/verify?sha256=${downloadedHash}`, otherCookie)).json()).matches, []);

  // Recent Exports now read from history.
  const recent = (await (await request("GET", "/api/user/recent-exports", stdCookie)).json()).recentExports;
  assert.equal(recent[0].id, record.id);

  // Integrity is for Administrators and Auditors only.
  assert.equal((await request("GET", "/api/conversions/integrity", stdCookie)).status, 403);
  const integrity = await (await request("GET", "/api/conversions/integrity", auditorCookie)).json();
  assert.equal(integrity.chain.ok, true);
  assert.equal(integrity.auditReconciliation.ok, true);
  assert.equal(integrity.auditReconciliation.historyRecords, 2);

  // Audit entries carry the conversion ID and no taxpayer identifiers.
  const conversionAudit = audit.logs.filter((entry) => entry.action === "CONVERSION");
  assert.equal(conversionAudit.length, 2);
  // Invariant: CONVERSION audit entries are always written with a details string.
  assert.ok(conversionAudit.some((entry) => entry.details!.includes(`conversionId=${record.id}`)));
  assert.equal(JSON.stringify(conversionAudit).includes(AGENT.tin), false);

  // System status reports the chain check.
  const status = await (await request("GET", "/api/admin/system-status", adminCookie)).json();
  assert.equal(status.totalConversions, 1);
  assert.equal(status.conversionHistory.ok, true);
});

test("HTTP: without a history store, conversions cannot be recorded", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-history-none-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const auth = createAuthStore(path.join(directory, "users.json"));
  const audit = createAuditStore(path.join(directory, "audit.json"));
  await Promise.all([auth.initialize(), audit.initialize()]);
  const server = createServer(auth, audit, { config: { configured: false } } as SapBundle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reg = await fetch(`${baseUrl}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Admin", email: "admin@example.com", password: "AdminPassword!123" })
  });
  // Invariant: registration of the first user succeeds and sets the session cookie; split() always returns at least one element.
  const cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
  const res = await fetch(`${baseUrl}/api/conversions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(successBody(sampleDat()))
  });
  assert.equal(res.status, 503);
});
