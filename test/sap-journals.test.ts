import test from "node:test";
import assert from "node:assert/strict";
import { buildDat } from "../shared/converter.ts";
import {
  JOURNAL_MAPPING_PROFILES,
  JOURNAL_PULL_REPORTS,
  isJournalReport,
  journalPullPlan,
  reconcileDat,
  toSource
} from "../shared/sap-journals.ts";
import type { JournalMappingProfile, JournalPull, JournalPullPlanOk } from "../shared/sap-journals.ts";

test("journal pull plan covers one calendar month", () => {
  const sj = journalPullPlan("SJ", "2026-02", 3) as JournalPullPlanOk;
  assert.deepEqual(sj.errors, []);
  assert.equal(sj.reportType, "SJ");
  assert.equal(sj.period, "2026-02");
  assert.equal(sj.direction, "sales");
  assert.deepEqual(sj.sources, ["sales-invoices"]);
  assert.equal(sj.from, "2026-02-01");
  assert.equal(sj.to, "2026-02-28");
  assert.equal(sj.branch, 3);

  const pj = journalPullPlan("PJ", "2024-02", null) as JournalPullPlanOk;
  assert.equal(pj.direction, "purchase");
  assert.deepEqual(pj.sources, ["purchase-invoices"]);
  assert.equal(pj.to, "2024-02-29");
  assert.equal(pj.branch, null);

  assert.equal((journalPullPlan("SJ", "2026-02", "3") as JournalPullPlanOk).branch, 3);
  assert.equal((journalPullPlan("SJ", "2026-02") as JournalPullPlanOk).branch, null);
  assert.equal(isJournalReport("SJ"), true);
  assert.equal(isJournalReport("1601EQ"), false);
  assert.equal(isJournalReport(undefined), false);
});

test("journal pull plan rejects bad input", () => {
  assert.match(journalPullPlan("GJ", "2026-02").errors[0] ?? "", /Supported: SJ, PJ/);
  assert.deepEqual(journalPullPlan("SJ", "2026-13").errors, ["Choose a valid reporting month (YYYY-MM)."]);
  for (const branch of [0, -1, "x", 1.5]) {
    assert.deepEqual(journalPullPlan("SJ", "2026-02", branch).errors, ["Choose a valid SAP branch."], String(branch));
  }
});

test("shipped profiles are pending approval with empty lists", () => {
  assert.deepEqual(JOURNAL_MAPPING_PROFILES.map((profile) => profile.id), ["SAPB1-JRNL-to-SJ", "SAPB1-JRNL-to-PJ"]);
  for (const profile of JOURNAL_MAPPING_PROFILES) {
    assert.equal(profile.status, "pending-approval");
    assert.deepEqual(profile.taxCodes, {});
    assert.deepEqual(profile.branches, {});
    assert.match(profile.reason, /approved VAT group list/);
  }
  assert.deepEqual(JOURNAL_PULL_REPORTS.SJ, { direction: "sales", sources: ["sales-invoices"] });
  assert.deepEqual(JOURNAL_PULL_REPORTS.PJ, { direction: "purchase", sources: ["purchase-invoices"] });
});

// ---- toSource -------------------------------------------------------------
// Fictitious data only.

const approved = (reportType: "SJ" | "PJ", over: Partial<JournalMappingProfile> = {}): JournalMappingProfile => ({
  id: `SAPB1-JRNL-to-${reportType}`,
  reportType,
  status: "approved",
  reason: "test",
  companyDB: "TESTDB",
  taxCodes: { OVAT: "vatable", OVATE: "exempt", OVATZ: "zero-rated", IVAT: "vatable" },
  branches: { "1": "0000", "2": "0001" },
  ...over
});

type Doc = Record<string, unknown>;
const invoice = (docEntry: number, over: Doc = {}, lines?: Doc[], objectType = "Invoice") => ({
  sourceIdentity: { objectType, docEntry, docNum: 100 + docEntry },
  sourceHash: `hash${docEntry}`,
  document: {
    DocNum: 100 + docEntry,
    DocDate: "2026-01-15",
    CardCode: "C1",
    CardName: "Customer One",
    FederalTaxID: "123-456-789-0000",
    NumAtCard: "SUP-77",
    Address: "1 Main St",
    Comments: "Jan sale",
    BPL_IDAssignedToInvoice: 1,
    DocCurrency: "PHP",
    Cancelled: "tNO",
    CancelStatus: "csNo",
    DocTotal: 1620,
    VatSum: 120,
    TotalDiscount: 0,
    WTAmount: 0,
    RoundingDiffAmount: 0,
    DownPaymentAmount: 0,
    DownPaymentAmountVat: 0,
    DocumentLines: lines ?? [
      { LineNum: 0, VatGroup: "OVAT", LineTotal: 1000, TaxTotal: 120 },
      { LineNum: 1, VatGroup: "OVATE", LineTotal: 200, TaxTotal: 0 },
      { LineNum: 2, VatGroup: "OVATZ", LineTotal: 300, TaxTotal: 0 }
    ],
    DocumentAdditionalExpenses: [],
    ...over
  }
});

const pullOf = (documents: unknown[], reportType: "SJ" | "PJ" = "SJ", over: Partial<JournalPull> = {}): JournalPull => ({
  kind: "journal",
  reportType,
  period: "2026-01",
  branch: 1,
  connection: { name: "t", companyDB: "TESTDB" },
  listings: [
    {
      source: reportType === "SJ" ? "sales-invoices" : "purchase-invoices",
      from: "2026-01-01",
      to: "2026-01-31",
      documents: documents as never
    }
  ],
  taxCodes: [{ Code: "XVAT", Name: "Mystery VAT" }],
  ...over
});

const agentInfo = { tin: "987654321", branch: "0000", rdo: "143", name: "TEST AGENT" };
const sj = (pull: JournalPull | null, extra: Partial<Parameters<typeof toSource>[1]> = {}) =>
  toSource(pull, { reportType: "SJ", profiles: [approved("SJ")], ...extra });

test("maps one invoice to one SJ row", () => {
  const s = sj(pullOf([invoice(1)]));
  assert.deepEqual(s.errors, []);
  assert.equal(s.branchCode, "0000");
  assert.deepEqual(s.rows, [
    ["01/15/2026", "123456789", "Customer One", "1 Main St", "Jan sale", "101", "1620.00", "1000.00", "200.00", "300.00", "0.00", "120.00", "1620.00"]
  ]);
  assert.equal(s.headers[1], "Customer TIN");
  assert.equal(s.reconciliation?.totals.gross, "1620.00");
  assert.equal(s.reconciliation?.matches, true);
  assert.equal(s.documents[0]?.label, "AR Invoice 101 (DocEntry 1)");
});

test("PJ reference uses NumAtCard, else DocNum", () => {
  const opts = { reportType: "PJ", profiles: [approved("PJ")] };
  const withRef = toSource(pullOf([invoice(1, {}, undefined, "PurchaseInvoice")], "PJ"), opts);
  assert.deepEqual(withRef.errors, []);
  assert.equal(withRef.rows[0]?.[5], "SUP-77");
  assert.equal(withRef.headers[1], "Vendor TIN");
  assert.equal(withRef.documents[0]?.label, "AP Invoice 101 (DocEntry 1)");
  const blank = toSource(pullOf([invoice(1, { NumAtCard: " " }, undefined, "PurchaseInvoice")], "PJ"), opts);
  assert.equal(blank.rows[0]?.[5], "101");
});

test("freight, rounding and discount reconcile", () => {
  const doc = invoice(
    1,
    {
      DocTotal: 1187.99, // 1000 + 100 freight - 50 discount + 138 VAT - 0.01 rounding
      VatSum: 138,
      TotalDiscount: 50,
      RoundingDiffAmount: -0.01,
      DocumentAdditionalExpenses: [{ ExpenseCode: 1, VatGroup: "IVAT", LineTotal: 100, TaxSum: 12 }]
    },
    [{ LineNum: 0, VatGroup: "OVAT", LineTotal: 1000, TaxTotal: 126 }]
  );
  const s = sj(pullOf([doc]));
  assert.deepEqual(s.errors, []);
  assert.equal(s.rows[0]?.[6], "1238.00");
  assert.equal(s.rows[0]?.[7], "1100.00");
  assert.equal(s.rows[0]?.[10], "50.00");
  assert.equal(s.rows[0]?.[12], "1188.00");
});

// Seen on a real SAP database: purchase invoices always deduct withholding from DocTotal, but
// some sales invoices carry a WTAmount that DocTotal does not deduct. Withholding is not part of
// the SJ/PJ derivation, so both forms reconcile; a difference of any other size still blocks.
test("DocTotal may or may not deduct the withholding tax", () => {
  const deducted = sj(pullOf([invoice(1, { WTAmount: 20, DocTotal: 1600 })]));
  assert.deepEqual(deducted.errors, [], "DocTotal = lines + VAT - WTAmount");
  const notDeducted = sj(pullOf([invoice(1, { WTAmount: 20, DocTotal: 1620 })]));
  assert.deepEqual(notDeducted.errors, [], "DocTotal = lines + VAT");
  assert.equal(notDeducted.rows[0]?.[12], "1620.00", "gross is lines + VAT either way");
  const wrong = sj(pullOf([invoice(1, { WTAmount: 20, DocTotal: 1500 })]));
  assert.match(wrong.errors.join("\n"), /AR Invoice 101.*DocTotal/);
});

test("inconsistent DocTotal blocks the document", () => {
  const s = sj(pullOf([invoice(1, { DocTotal: 1700 })]));
  assert.match(s.errors.join("\n"), /AR Invoice 101.*DocTotal/);
  assert.deepEqual(s.rows, []);
});

test("unknown or blank VatGroup blocks and names the code", () => {
  const unknown = sj(pullOf([invoice(1, {}, [{ LineNum: 0, VatGroup: "XVAT", LineTotal: 1500, TaxTotal: 120 }])]));
  assert.match(unknown.errors.join("\n"), /XVAT.*Mystery VAT/);
  const blank = sj(pullOf([invoice(1, {}, [{ LineNum: 0, VatGroup: "", LineTotal: 1500, TaxTotal: 120 }])]));
  assert.match(blank.errors.join("\n"), /no VatGroup/);
});

test("invoice from another branch blocks; single-branch profile blocks a branched invoice", () => {
  const other = sj(pullOf([invoice(1, { BPL_IDAssignedToInvoice: 2 })]));
  assert.match(other.errors.join("\n"), /AR Invoice 101.*branch/);
  const single = sj(pullOf([invoice(1)], "SJ", { branch: null }), { profiles: [approved("SJ", { branches: "single-branch" })] });
  assert.match(single.errors.join("\n"), /AR Invoice 101.*branch/);
  const ok = sj(pullOf([invoice(1, { BPL_IDAssignedToInvoice: null })], "SJ", { branch: null }), {
    profiles: [approved("SJ", { branches: "single-branch" })]
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.branchCode, null);
});

test("companyDB mismatch refuses the pull; unmapped pull branch is refused", () => {
  const db = sj(pullOf([invoice(1)], "SJ", { connection: { name: "t", companyDB: "OTHERDB" } }));
  assert.match(db.errors.join("\n"), /OTHERDB/);
  assert.deepEqual(db.rows, []);
  const branch = sj(pullOf([invoice(1)], "SJ", { branch: 9 }));
  assert.match(branch.errors.join("\n"), /branch 9/);
  const none = sj(pullOf([invoice(1)], "SJ", { branch: null }));
  assert.match(none.errors.join("\n"), /branch/);
});

test("pending profile blocks conversion but still lists documents", () => {
  const s = toSource(pullOf([invoice(1)]), { reportType: "SJ" });
  assert.match(s.errors.join("\n"), /pending approval/);
  assert.equal(s.documents.length, 1);
  assert.equal(s.profile?.id, "SAPB1-JRNL-to-SJ");
});

test("cancelled and cancellation documents are flagged; excluding the pair leaves a clean pull", () => {
  const docs = [invoice(1), invoice(2, { Cancelled: "tYES" }), invoice(3, { CancelStatus: "csCancellation" })];
  const flagged = sj(pullOf(docs));
  assert.equal(flagged.documents.filter((d) => d.issues.length).length, 2);
  assert.ok(flagged.errors.length >= 2);
  const clean = sj(pullOf(docs), { excluded: ["Invoice:2", "Invoice:3"] });
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.rows.length, 1);
  assert.equal(clean.reconciliation?.excludedDocuments, 2);
});

test("excluding everything is an error; no documents is an error", () => {
  const all = sj(pullOf([invoice(1)]), { excluded: ["Invoice:1"] });
  assert.match(all.errors.join("\n"), /excluded/);
  const none = sj(pullOf([]));
  assert.match(none.errors.join("\n"), /no invoices/i);
});

test("drawn down payment blocks", () => {
  const s = sj(pullOf([invoice(1, { DownPaymentAmount: 100, DownPaymentAmountVat: 12, DocTotal: 1508 })]));
  assert.match(s.errors.join("\n"), /down payment/);
});

test("bad TIN is a document issue, missing branch suffix accepted", () => {
  const bad = sj(pullOf([invoice(1, { FederalTaxID: "" })]));
  assert.match(bad.errors.join("\n"), /TIN/);
  const noBranch = sj(pullOf([invoice(1, { FederalTaxID: "123-456-789" })]));
  assert.deepEqual(noBranch.errors, []);
  assert.equal(noBranch.rows[0]?.[1], "123456789");
});

test("wrong report, wrong listing range and missing source are refused", () => {
  assert.match(toSource(pullOf([invoice(1)]), { reportType: "PJ", profiles: [approved("PJ")] }).errors.join("\n"), /pulled for SJ/);
  const bad = pullOf([invoice(1)]);
  bad.listings[0]!.to = "2026-01-30";
  assert.match(sj(bad).errors.join("\n"), /2026-01-30/);
  assert.match(sj(pullOf([invoice(1)], "SJ", { listings: [] })).errors.join("\n"), /did not include sales-invoices/);
  assert.match(toSource(null, { reportType: "SJ" }).errors.join("\n"), /missing or incomplete/);
});

test("toSource rows build a valid SJ DAT", () => {
  const s = sj(pullOf([invoice(1)]));
  const result = buildDat({ headers: s.headers, rows: s.rows, rowNumbers: s.rowNumbers, reportType: "SJ", period: "2026-01", agent: agentInfo });
  assert.deepEqual(result.errors, []);
  assert.equal(result.detailCount, 1);
  assert.match(result.text, /D,DSJ,01\/15\/2026,123456789,/);
});

test("reconciles a clean SJ pull", () => {
  const s = sj(pullOf([invoice(1), invoice(2)]));
  const result = buildDat({ headers: s.headers, rows: s.rows, rowNumbers: s.rowNumbers, reportType: "SJ", period: "2026-01", agent: agentInfo });
  assert.equal(result.totalGross, "3240.00");
  assert.equal(result.totalTaxBase, "2000.00");
  assert.equal(result.totalVatExempt, "400.00");
  assert.equal(result.totalVatZero, "600.00");
  assert.deepEqual(reconcileDat(s, result, "0000"), []);
});

test("detail count or total mismatch is reported", () => {
  const s = sj(pullOf([invoice(1), invoice(2)]));
  const result = buildDat({ headers: s.headers, rows: s.rows.slice(0, 1), rowNumbers: [1], reportType: "SJ", period: "2026-01", agent: agentInfo });
  const problems = reconcileDat(s, result, "0000").join("\n");
  assert.match(problems, /1 detail records/);
  assert.match(problems, /gross/i);
  assert.match(reconcileDat(null, result, "0000").join("\n"), /could not be reconciled/);
});

test("agent branch mismatch fails reconciliation", () => {
  const s = sj(pullOf([invoice(1, { BPL_IDAssignedToInvoice: 2 })], "SJ", { branch: 2 }));
  const result = buildDat({ headers: s.headers, rows: s.rows, rowNumbers: s.rowNumbers, reportType: "SJ", period: "2026-01", agent: { ...agentInfo, branch: "0000" } });
  assert.equal(s.branchCode, "0001");
  assert.match(reconcileDat(s, result, "0000").join("\n"), /0001.*0000|0000.*0001/);
  assert.deepEqual(reconcileDat(s, result, "0001"), []);
});
