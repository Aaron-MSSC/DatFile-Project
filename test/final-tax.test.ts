import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { buildDat } from "../shared/converter.ts";
import { buildWorksheet, isWorksheetForm } from "../shared/final-tax.ts";
import type { Cell } from "../shared/types.ts";

const AGENT = { tin: "987654321", branch: "0000", rdo: "050", name: "SAMPLE AGENT CORP" };
const HEADERS = ["Vendor TIN", "Branch Code", "Company Name", "Last Name", "First Name", "Middle Name", "ATC", "Nature of Income", "Income Payment", "Tax Rate", "Tax Amount", "Reporting Month"];
// Fictitious payees. Two rows for payee 1 under WC310 (two months), one under WI250.
const ROWS: Cell[][] = [
  ["123456789", "0000", "ALPHA TRADING INC", "", "", "", "WC310", "Interest", 1000, 20, 200, "04/2026"],
  ["123456789", "0000", "ALPHA TRADING INC", "", "", "", "WC310", "Interest", 500.5, 20, 100.1, "05/2026"],
  ["111222333", "000", "", "DELA CRUZ", "JUAN", "SANTOS", "WI250", "Royalties", 2000, 10, 200, "05/2026"]
];
const input = (reportType: string, period: string, rows: Cell[][] = ROWS) => ({
  headers: HEADERS, rows, rowNumbers: rows.map((_, i) => i + 2), reportType, period, agent: AGENT
});
const sheet = (bytes: Uint8Array, name: string) =>
  XLSX.utils.sheet_to_json<Cell[]>(XLSX.read(bytes, { type: "array" }).Sheets[name]!, { header: 1, defval: "" });

test("worksheet forms are 0619F and 2306, not DAT report types", () => {
  assert.equal(isWorksheetForm("0619F"), true);
  assert.equal(isWorksheetForm("2306"), true);
  assert.equal(isWorksheetForm("1601FQ"), false);
  // Acceptance criterion AC-022: selecting 0619-F never produces a DAT file.
  assert.deepEqual(buildDat(input("0619F", "2026-05")).errors, ["Choose a supported reporting type."]);
});

test("0619-F worksheet totals tax per ATC and rate and reconciles with the source rows", () => {
  const monthRows = ROWS.filter((row) => row[11] === "05/2026");
  const result = buildWorksheet(XLSX, input("0619F", "2026-05", monthRows));
  assert.deepEqual(result.errors, []);
  assert.equal(result.filename, "98765432100000520260619F-remittance.xlsx");
  assert.equal(result.text, "");
  assert.equal(result.detailCount, 2);
  assert.equal(result.summary, "2 detail records · Total income 2500.50 · Total tax withheld 300.10");
  const remittance = sheet(result.bytes!, "Remittance");
  const header = remittance.findIndex((row) => row[0] === "ATC");
  assert.deepEqual(remittance.slice(header + 1), [
    ["WC310", 20, 500.5, 100.1, 1],
    ["WI250", 10, 2000, 200, 1],
    ["Total", "", 2500.5, 300.1, 2]
  ]);
  assert.equal(sheet(result.bytes!, "Payees").length, 3, "header + one row per source row");
  assert.match(remittance[1]![0] as string, /not a BIR filing/);
});

test("0619-F rejects rows from another month and warns for a quarter-end month", () => {
  const wrongMonth = buildWorksheet(null, input("0619F", "2026-05"));
  assert.match(wrongMonth.errors.join("\n"), /Row 2: Reporting Month does not match the selected reporting period/);
  const quarterEnd = buildWorksheet(null, input("0619F", "2026-06", [ROWS[2]!.slice(0, 11)]));
  assert.deepEqual(quarterEnd.errors, []);
  assert.match(quarterEnd.notices!.join(" "), /third month are reported on 1601-FQ/);
});

test("2306 certificate data consolidates per payee, ATC and rate for the quarter with monthly income", () => {
  const result = buildWorksheet(XLSX, input("2306", "2026-05"));
  assert.deepEqual(result.errors, []);
  assert.equal(result.filename, "98765432100000520262306-certificates.xlsx");
  assert.equal(result.detailCount, 3);
  const rows = sheet(result.bytes!, "Certificates");
  const header = rows.findIndex((row) => row[0] === "Payee TIN");
  assert.deepEqual(rows.slice(header + 1), [
    ["111-222-333-000", "", "DELA CRUZ", "JUAN", "SANTOS", "04/01/2026", "06/30/2026", "WI250", "Royalties", 10, 0, 2000, 0, 2000, 200],
    ["123-456-789-0000", "ALPHA TRADING INC", "", "", "", "04/01/2026", "06/30/2026", "WC310", "Interest", 20, 1000, 500.5, 0, 1500.5, 300.1]
  ]);
});

test("2306 leaves monthly columns blank when a row has no Reporting Month", () => {
  const rows = ROWS.map((row) => row.slice(0, 11));
  const result = buildWorksheet(XLSX, { ...input("2306", "2026-05", rows), headers: HEADERS.slice(0, 11) });
  assert.deepEqual(result.errors, []);
  const data = sheet(result.bytes!, "Certificates");
  const alpha = data.find((row) => row[1] === "ALPHA TRADING INC")!;
  assert.deepEqual(alpha.slice(10), ["", "", "", 1500.5, 300.1]);
});

test("worksheets apply the alphalist row and agent rules", () => {
  const bad = ROWS.map((row) => [...row]);
  bad[0]![0] = "12345";
  bad[1]![6] = "ZZ999";
  const result = buildWorksheet(null, { ...input("2306", "2026-05", bad), agent: { ...AGENT, rdo: "5" } });
  const text = result.errors.join("\n");
  assert.match(text, /Withholding agent RDO code/);
  assert.equal(result.bytes, undefined);
  const rowErrors = buildWorksheet(null, input("2306", "2026-05", bad));
  assert.match(rowErrors.errors.join("\n"), /Row 2: Vendor TIN must contain exactly 9 digits/);
  assert.match(rowErrors.errors.join("\n"), /Row 3: ATC ZZ999 is not present/);
});

test("1601-FQ DAT carries the unverified-layout notice", () => {
  const result = buildDat(input("1601FQ", "2026-05"));
  assert.deepEqual(result.errors, []);
  assert.equal(result.filename, "98765432100000520261601FQ.DAT");
  assert.match(result.text, /^HQAP,H1601FQ,987654321,0000,SAMPLE AGENT CORP,05\/2026,050\r\n/);
  assert.match(result.text, /\r\nC1,1601FQ,987654321,0000,05\/2026,3500\.50,500\.10$/);
  assert.match(result.notices!.join(" "), /not yet been verified against a BIR reference file/);
  assert.equal(buildDat(input("1601EQ", "2026-05", [])).notices, undefined);
});

test("worksheets enforce the same aggregate amount limits as buildDat", () => {
  const big: Cell[][] = [0, 1].map(() => ["123456789", "0000", "ALPHA TRADING INC", "", "", "", "WC310", "Interest", 99999999999, 20, 10, "05/2026"]);
  const result = buildWorksheet(null, input("2306", "2026-05", big));
  assert.match(result.errors.join("\n"), /Total income exceeds the documented 11-digit amount limit/);
  assert.equal(result.bytes, undefined);
});
