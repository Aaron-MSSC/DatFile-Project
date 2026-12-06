import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createSapConnector, loadConnectorConfig } from "../server/sap-connector.ts";
import { toSource } from "../shared/sap-journals.ts";
import type { JournalMappingProfile, JournalPull } from "../shared/sap-journals.ts";

// The fixtures are byte copies of the golden files in the EIS repository
// (SAPB1-EIS-API.Tests/Contracts/journals-*.json), which its own tests pin to the
// real controller output. Re-copy them when the EIS contract changes.
const fixture = (name: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/eis-journals/${name}.json`, import.meta.url), "utf8"));
const documents = fixture("documents");
const branches = fixture("branches");
const taxCodes = fixture("tax-codes");

const env = {
  SAP_BIR_API_BASE_URL: "https://bir-api.example.test",
  SAP_BIR_API_TOKEN_URL: "https://idp.example.test/oauth2/token",
  SAP_BIR_API_CLIENT_ID: "dat-converter",
  SAP_BIR_API_CLIENT_SECRET: "test-secret-value",
  SAP_BIR_API_CONNECTION: "BU Alpha"
};

function serve(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

// Serves the EIS golden files exactly as the real endpoints would.
const fetchImpl = (async (url: string) => {
  if (url.startsWith("https://idp.example.test")) return serve({ access_token: "token-1", expires_in: 3600 });
  const path = new URL(url).pathname;
  if (path.endsWith("/journals/documents")) return serve(documents);
  if (path.endsWith("/journals/branches")) return serve(branches);
  if (path.endsWith("/journals/tax-codes")) return serve(taxCodes);
  return new Response("{}", { status: 404 });
}) as unknown as typeof fetch;

const profile: JournalMappingProfile = {
  id: "SAPB1-JRNL-to-SJ", reportType: "SJ", status: "approved", reason: "", companyDB: documents.companyDB,
  taxCodes: { OVAT: "vatable", OVATE: "exempt", OVATZ: "zero-rated" },
  branches: { "2": "0001" }
};

test("EIS golden files pull and convert", async () => {
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl });
  const pull = await connector.pullJournal({ reportType: "SJ", period: "2026-01", sapBranch: 2 });

  assert.equal(pull.connection.companyDB, documents.companyDB);
  assert.equal(pull.taxCodes.length, taxCodes.codes.length);
  assert.equal(pull.listings[0]?.documents.length, documents.documents.length);

  // Document 102 is the cancelled one: it is reported, not silently dropped.
  const all = toSource(pull as unknown as JournalPull, { reportType: "SJ", profiles: [profile] });
  const cancelled = all.documents.find((item) => item.docNum === 5002);
  assert.ok(cancelled, "the cancelled invoice is listed");
  assert.match(cancelled.issues.join("\n"), /cancel/i);
  assert.match(cancelled.issues.join("\n"), /down payment/i);
  assert.ok(all.errors.length > 0, "a cancelled invoice blocks conversion until excluded");

  const source = toSource(pull as unknown as JournalPull, { reportType: "SJ", profiles: [profile], excluded: [cancelled.key] });
  assert.deepEqual(source.errors, []);
  assert.equal(source.rows.length, 1);
  assert.equal(source.branchCode, "0001");
  // gross = vatable (1000 + 100 freight) + exempt 200 + zero-rated 300 + VAT 132
  assert.equal(source.reconciliation?.totals.gross, "1732.00");
  assert.equal(source.reconciliation?.totals.vat, "132.00");
});

test("EIS branches golden file feeds the picker", async () => {
  const connector = createSapConnector(loadConnectorConfig(env), { fetchImpl });
  const listed = await connector.listJournalBranches();

  assert.deepEqual(listed.branches, branches.branches);
  for (const branch of listed.branches as Array<{ BPLID: unknown; BPLName: unknown; Disabled: unknown }>) {
    assert.equal(typeof branch.BPLID, "number");
    assert.equal(typeof branch.BPLName, "string");
    assert.match(String(branch.Disabled), /^t(YES|NO)$/);
  }
});
