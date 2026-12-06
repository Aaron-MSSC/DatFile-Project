import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConnectorError, createSapConnector, loadConnectorConfig } from "../server/sap-connector.ts";
import { createAuthStore } from "../server/auth.ts";
import { createAuditStore } from "../server/audit.ts";
import { createServer } from "../server/server.ts";

const env = {
  SAP_BIR_API_BASE_URL: "https://bir-api.example.test",
  SAP_BIR_API_TOKEN_URL: "https://idp.example.test/oauth2/token",
  SAP_BIR_API_CLIENT_ID: "dat-converter",
  SAP_BIR_API_CLIENT_SECRET: "test-secret-value",
  SAP_BIR_API_CONNECTION: "BU Alpha"
};

// The parts of the fetch init the connector sends that these tests read:
// plain-object headers and a string body (see send/requestToken in sap-connector.ts).
type FakeInit = { body?: string; headers: Record<string, string>; redirect?: string };
type FakeOptions = { tokenStatus?: number; apiStatus?: (url: URL, init: FakeInit) => number; documents?: unknown[] };

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function listing(source: string | null, from: string | null, to: string | null, documents: unknown[] = []) {
  return { companyDB: "TESTDB", source, objectType: "PurchaseInvoice", direction: "purchase", from, to, scannedCount: documents.length + 3, documentCount: documents.length, documents };
}

// Fake identity provider + BIR API. Records every request.
function fakeFetch({ tokenStatus = 200, apiStatus = () => 200, documents = [] }: FakeOptions = {}) {
  const calls: Array<{ url: string; init: FakeInit }> = [];
  let tokens = 0;
  // Cast: the connector always calls fetchImpl(url: string, init) with the
  // FakeInit shape above, so the fake accepts only that, not every fetch overload.
  const impl = (async (url: string, init: FakeInit) => {
    calls.push({ url, init });
    if (url.startsWith("https://idp.example.test")) {
      tokens += 1;
      return tokenStatus === 200
        ? json(200, { access_token: `token-${tokens}`, expires_in: 3600 })
        : json(tokenStatus, { error: "invalid_client" });
    }
    const parsed = new URL(url);
    const status = apiStatus(parsed, init);
    if (status !== 200) return json(status, { title: "Problem", detail: "Narrow the date range and pull again." });
    if (parsed.pathname.endsWith("/codes")) return json(200, { companyDB: "TESTDB", codes: [{ WTCode: "WC158", OfficialCode: "WC158" }] });
    const p = parsed.searchParams;
    return json(200, listing(p.get("source"), p.get("from"), p.get("to"), p.get("source") === "purchase-invoices" ? documents : []));
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("configuration requires HTTPS URLs and client credentials, and stays unconfigured when unset", () => {
  assert.equal(loadConnectorConfig({}).configured, false);
  assert.equal(loadConnectorConfig(env).configured, true);
  assert.equal(loadConnectorConfig(env).scope, "documents.read");

  const insecure = loadConnectorConfig({ ...env, SAP_BIR_API_BASE_URL: "http://bir-api.example.test" });
  assert.equal(insecure.configured, false);
  assert.match(insecure.errors.join(" "), /must use HTTPS/);

  const noSecret = loadConnectorConfig({ ...env, SAP_BIR_API_CLIENT_SECRET: "" });
  assert.match(noSecret.errors.join(" "), /CLIENT_SECRET is not set/);

  const devRemote = loadConnectorConfig({ SAP_BIR_API_BASE_URL: "https://bir-api.example.test", SAP_BIR_API_DEV_NO_AUTH: "1" });
  assert.equal(devRemote.configured, true, "no client id/secret or token URL needed");
  assert.equal(devRemote.tokenUrl, null);

  const devProduction = loadConnectorConfig({ SAP_BIR_API_BASE_URL: "https://bir-api.example.test", SAP_BIR_API_DEV_NO_AUTH: "1", NODE_ENV: "production" });
  assert.equal(devProduction.configured, false);
  assert.match(devProduction.errors.join(" "), /not allowed when NODE_ENV=production/);

  const devLocal = loadConnectorConfig({ SAP_BIR_API_BASE_URL: "https://localhost:7001", SAP_BIR_API_DEV_NO_AUTH: "1" });
  assert.equal(devLocal.configured, true);

  // Plain HTTP only for a loopback host, and only in dev no-auth mode.
  const devLocalHttp = loadConnectorConfig({ SAP_BIR_API_BASE_URL: "http://localhost:5234", SAP_BIR_API_DEV_NO_AUTH: "1" });
  assert.equal(devLocalHttp.configured, true);
  assert.equal(devLocalHttp.baseUrl, "http://localhost:5234/");
  const devRemoteHttp = loadConnectorConfig({ SAP_BIR_API_BASE_URL: "http://bir-api.example.test", SAP_BIR_API_DEV_NO_AUTH: "1" });
  assert.match(devRemoteHttp.errors.join(" "), /must use HTTPS/);
  const authLocalHttp = loadConnectorConfig({ ...env, SAP_BIR_API_BASE_URL: "http://localhost:5234" });
  assert.match(authLocalHttp.errors.join(" "), /must use HTTPS/);

  // Errors never echo the secret.
  assert.doesNotMatch(JSON.stringify(insecure.errors), /test-secret-value/);
});

test("pull obtains a documents.read token once and requests each source for the quarter", async () => {
  const fake = fakeFetch();
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl: fake.impl });

  const pull = await connector.pullWithholding({ reportType: "1601EQ", period: "2026-05" });

  assert.equal(pull.from, "2026-04-01");
  assert.equal(pull.to, "2026-06-30");
  assert.equal(pull.connection.name, "BU Alpha");
  assert.deepEqual(pull.listings.map((item) => item.source), ["purchase-invoices", "purchase-credit-memos"]);

  const tokenCalls = fake.calls.filter((call) => call.url.startsWith("https://idp."));
  assert.equal(tokenCalls.length, 1, "parallel source requests share one token request");
  // Invariant: the length check above guarantees tokenCalls[0].
  const form = new URLSearchParams(tokenCalls[0]!.init.body);
  assert.equal(form.get("grant_type"), "client_credentials");
  assert.equal(form.get("scope"), "documents.read");

  const apiCalls = fake.calls.filter((call) => call.url.startsWith("https://bir-api."));
  assert.equal(apiCalls.length, 3);
  for (const call of apiCalls) {
    // Invariant: outside dev no-auth mode every API call carries a Bearer Authorization header.
    assert.match(call.init.headers.Authorization!, /^Bearer token-\d$/);
    assert.equal(call.init.redirect, "error");
  }
  assert.ok(apiCalls.some((call) => call.url === "https://bir-api.example.test/api/v2/withholding-tax/documents?source=purchase-credit-memos&from=2026-04-01&to=2026-06-30"));

  await connector.pullWithholding({ reportType: "1601EQ", period: "2026-05" });
  assert.equal(fake.calls.filter((call) => call.url.startsWith("https://idp.")).length, tokenCalls.length, "token is cached");
});

test("dev no-auth mode pulls without a token request or Authorization header", async () => {
  const fake = fakeFetch();
  const config = loadConnectorConfig({ SAP_BIR_API_BASE_URL: "https://bir-api.example.test", SAP_BIR_API_DEV_NO_AUTH: "1" });
  const connector = createSapConnector(config, { fetchImpl: fake.impl });

  const pull = await connector.pullWithholding({ reportType: "1601EQ", period: "2026-05" });

  assert.equal(pull.listings.length, 2);
  assert.equal(fake.calls.filter((call) => call.url.startsWith("https://idp.")).length, 0);
  for (const call of fake.calls) assert.equal(call.init.headers.Authorization, undefined);
});

test("a 401 refreshes the token once; failures reject the whole pull with meaningful errors", async () => {
  let rejected = 0;
  const retry = fakeFetch({ apiStatus: () => (rejected++ === 0 ? 401 : 200) });
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl: retry.impl });
  const codes = await connector.listCodes();
  assert.equal(codes.codes.length, 1);

  const cases: Array<[FakeOptions, string, RegExp]> = [
    [{ tokenStatus: 400 }, "auth", /refused the converter's credentials/],
    [{ apiStatus: () => 403 }, "auth", /documents.read scope/],
    [{ apiStatus: (url) => (url.pathname.endsWith("/codes") ? 200 : 422) }, "limit", /too large. Narrow the date range/],
    [{ apiStatus: () => 502 }, "unavailable", /unavailable \(HTTP 502\)/]
  ];
  for (const [options, kind, message] of cases) {
    const fake = fakeFetch(options);
    const failing = createSapConnector(loadConnectorConfig(env), { fetchImpl: fake.impl });
    await assert.rejects(
      failing.pullWithholding({ reportType: "1601EQ", period: "2026-05" }),
      (error) => error instanceof ConnectorError && error.kind === kind && message.test(error.message)
    );
  }

  const offline = createSapConnector(loadConnectorConfig(env), {
    fetchImpl: async () => { throw new TypeError("fetch failed"); }
  });
  await assert.rejects(offline.pullWithholding({ reportType: "1601EQ", period: "2026-05" }), /could not be reached/);

  const unsupported = createSapConnector(loadConnectorConfig(env), { fetchImpl: fakeFetch().impl });
  await assert.rejects(unsupported.pullWithholding({ reportType: "1600VT", period: "2026-05" }), /not available for 1600VT/);
});

test("server routes require a signed-in operator and audit pulls without taxpayer data", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-sap-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createAuthStore(path.join(directory, "users.json"));
  const audit = createAuditStore(path.join(directory, "audit.json"));
  await store.initialize();
  await audit.initialize();

  const taxpayerDocument = {
    sourceIdentity: { objectType: "PurchaseInvoice", docEntry: 7, docNum: 70 },
    sourceHash: "b".repeat(64),
    document: { CardName: "SECRET SUPPLIER NAME", FederalTaxID: "555-666-777-0000", WithholdingTaxDataCollection: [] }
  };
  let failNext = false;
  const fake = fakeFetch({ documents: [taxpayerDocument], apiStatus: () => (failNext ? 503 : 200) });
  const config = loadConnectorConfig(env);
  const server = createServer(store, audit, { config, connector: createSapConnector(config, { fetchImpl: fake.impl }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const anonymous = await fetch(`${base}/api/connectors/sap/status`);
  assert.equal(anonymous.status, 401);

  const register = await fetch(`${base}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Operator", email: "operator@example.test", password: "Str0ng!Passw0rd" })
  });
  assert.equal(register.status, 201);
  // Invariant: the 201 registration above sets the session cookie; split() always returns at least one element.
  const cookie = register.headers.get("set-cookie")!.split(";")[0]!;

  const status = await (await fetch(`${base}/api/connectors/sap/status`, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(status, { configured: true, connectionName: "BU Alpha", problems: [] });
  assert.doesNotMatch(JSON.stringify(status), /secret/i);

  const formPost = await fetch(`${base}/api/connectors/sap/pull`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: "reportType=1601EQ&period=2026-05"
  });
  assert.equal(formPost.status, 415);

  const pullResponse = await fetch(`${base}/api/connectors/sap/pull`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ reportType: "1601EQ", period: "2026-05" })
  });
  assert.equal(pullResponse.status, 200);
  const pull = await pullResponse.json();
  assert.equal(pull.listings[0].documents.length, 1);

  failNext = true;
  const failed = await fetch(`${base}/api/connectors/sap/pull`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ reportType: "1601EQ", period: "2026-05" })
  });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /unavailable/);

  const entries = audit.getLogs({ limit: 10 }).filter((entry) => entry.action === "SAP_PULL");
  assert.equal(entries.length, 2);
  // Invariant: the length check above guarantees entries[0] and entries[1]; SAP_PULL entries are always written with details.
  assert.equal(entries[0]!.status, "FAILED");
  assert.equal(entries[1]!.status, "SUCCESS");
  assert.equal(entries[1]!.reportType, "1601EQ");
  assert.deepEqual(entries[1]!.recordCounts, { totalRows: 7, validRecords: 1, errorCount: 0 });
  assert.match(entries[1]!.details!, /connection=BU Alpha; period=2026-05; range=2026-04-01\.\.2026-06-30/);

  const persisted = await fs.readFile(path.join(directory, "audit.json"), "utf8");
  assert.doesNotMatch(persisted, /SECRET SUPPLIER NAME|555-666-777|test-secret-value/);
});

// ---- journal pull (SJ/PJ) -----------------------------------------------------

function journalFetch({ badListing = false, wrongTaxCodeField = false, documents = [] as unknown[] } = {}) {
  const calls: string[] = [];
  const impl = (async (url: string) => {
    calls.push(url);
    if (url.startsWith("https://idp.example.test")) return json(200, { access_token: "token-1", expires_in: 3600 });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/journals/tax-codes")) return json(200, { companyDB: "TESTDB", ...(wrongTaxCodeField ? { taxCodes: [] } : { codes: [{ Code: "OVAT", Name: "Output VAT" }] }) });
    if (parsed.pathname.endsWith("/journals/branches")) return json(200, { companyDB: "TESTDB", branches: [{ BPLID: 2, BPLName: "Cebu", Disabled: "tNO" }] });
    if (parsed.pathname.endsWith("/journals/documents")) {
      const p = parsed.searchParams;
      return json(200, {
        companyDB: "TESTDB",
        source: badListing ? "other" : p.get("source"),
        objectType: "Invoice",
        direction: "sales",
        from: p.get("from"),
        to: p.get("to"),
        scannedCount: documents.length,
        documentCount: documents.length,
        documents
      });
    }
    return json(404, {});
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("journal pull requests the month, branch and tax codes", async () => {
  const fake = journalFetch();
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl: fake.impl });

  const pull = await connector.pullJournal({ reportType: "SJ", period: "2026-01", sapBranch: 2 });

  assert.equal(pull.kind, "journal");
  assert.equal(pull.from, "2026-01-01");
  assert.equal(pull.to, "2026-01-31");
  assert.equal(pull.branch, 2);
  assert.equal(pull.connection.companyDB, "TESTDB");
  assert.deepEqual(pull.listings.map((item) => item.source), ["sales-invoices"]);
  assert.equal(pull.taxCodes.length, 1);
  assert.ok(fake.calls.includes("https://bir-api.example.test/api/v2/journals/documents?source=sales-invoices&from=2026-01-01&to=2026-01-31&branch=2"));
  assert.ok(fake.calls.includes("https://bir-api.example.test/api/v2/journals/tax-codes"));

  await connector.pullJournal({ reportType: "PJ", period: "2026-01" });
  assert.ok(fake.calls.includes("https://bir-api.example.test/api/v2/journals/documents?source=purchase-invoices&from=2026-01-01&to=2026-01-31"), "no branch filter when none is chosen");

  const branches = await connector.listJournalBranches();
  assert.equal(branches.branches.length, 1);
});

test("journal pull rejects a tax-code list without a codes array", async () => {
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl: journalFetch({ wrongTaxCodeField: true }).impl });
  await assert.rejects(connector.pullJournal({ reportType: "SJ", period: "2026-01" }), (error: ConnectorError) => error.kind === "response" && error.message === "The VAT group list has an unexpected format.");
});

test("journal pull rejects a malformed listing and a bad request", async () => {
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl: journalFetch({ badListing: true }).impl });
  await assert.rejects(connector.pullJournal({ reportType: "SJ", period: "2026-01" }), (error: ConnectorError) => error.kind === "response" && /sales-invoices listing/.test(error.message));
  const ok = createSapConnector(loadConnectorConfig(env), { fetchImpl: journalFetch().impl });
  await assert.rejects(ok.pullJournal({ reportType: "SJ", period: "2026-13" }), (error: ConnectorError) => error.kind === "request" && error.statusCode === 400);
});

test("server routes SJ pulls to the journal connector and lists branches for signed-in users only", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-sap-j-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createAuthStore(path.join(directory, "users.json"));
  const audit = createAuditStore(path.join(directory, "audit.json"));
  await store.initialize();
  await audit.initialize();

  const secretInvoice = {
    sourceIdentity: { objectType: "Invoice", docEntry: 7, docNum: 70 },
    sourceHash: "c".repeat(64),
    document: { CardName: "SECRET CUSTOMER NAME", FederalTaxID: "555-666-777-0000", DocumentLines: [] }
  };
  const fake = journalFetch({ documents: [secretInvoice] });
  const config = loadConnectorConfig(env);
  const server = createServer(store, audit, { config, connector: createSapConnector(config, { fetchImpl: fake.impl }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal((await fetch(`${base}/api/connectors/sap/branches`)).status, 401);

  const register = await fetch(`${base}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Operator", email: "operator@example.test", password: "Str0ng!Passw0rd" })
  });
  const cookie = register.headers.get("set-cookie")!.split(";")[0]!;

  const branches = await (await fetch(`${base}/api/connectors/sap/branches`, { headers: { Cookie: cookie } })).json();
  assert.equal(branches.branches[0].BPLID, 2);

  const pullResponse = await fetch(`${base}/api/connectors/sap/pull`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ reportType: "SJ", period: "2026-01", sapBranch: 2 })
  });
  assert.equal(pullResponse.status, 200);
  const pull = await pullResponse.json();
  assert.equal(pull.kind, "journal");
  assert.equal(pull.listings[0].documents.length, 1);

  const bad = await fetch(`${base}/api/connectors/sap/pull`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ reportType: "SJ", period: "2026-01", sapBranch: "abc" })
  });
  assert.equal(bad.status, 400);

  const entries = audit.getLogs({ limit: 10 }).filter((entry) => entry.action === "SAP_PULL");
  const success = entries.find((entry) => entry.status === "SUCCESS")!;
  assert.equal(success.reportType, "SJ");
  assert.deepEqual(success.recordCounts, { totalRows: 1, validRecords: 1, errorCount: 0 });
  assert.match(success.details!, /period=2026-01; range=2026-01-01\.\.2026-01-31; sapBranch=2/);
  const persisted = await fs.readFile(path.join(directory, "audit.json"), "utf8");
  assert.doesNotMatch(persisted, /SECRET CUSTOMER NAME|555-666-777|test-secret-value/);
});
