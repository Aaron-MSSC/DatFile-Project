import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { dataOnlySource, detectForm, duplicateFilenameJobs, evaluateJob, planSheets } from "../shared/batch.ts";
import { buildTemplate, exampleRows, templateColumns } from "../shared/templates.ts";
import type { Cell } from "../shared/types.ts";

const AGENT = { tin: "111222333", branch: "0000", rdo: "050", name: "SAMPLE AGENT CORP" };
const BASE = { reportType: "1601EQ", period: "2026-03", agent: AGENT };

function headings(type: string): string[] {
  return templateColumns(type).map((column) => column.heading);
}

test("dataOnlySource skips leading blank rows and numbers rows from the sheet", () => {
  const source = dataOnlySource([[], ["", ""], ["A", " B "], [1, 2], [], [3, 4]]);
  assert.deepEqual(source.headers, ["A", "B"]);
  assert.equal(source.rows.length, 3);
  assert.deepEqual(source.rowNumbers, [4, 5, 6]);
  assert.deepEqual(dataOnlySource([[], [""]]), { headers: [], rows: [], rowNumbers: [] });
});

test("planSheets lists template guide sheets as skipped", () => {
  assert.deepEqual(planSheets(["Data", "Example", "Instructions", "Lists", "March"]), [
    { sheetName: "Data", skipReason: null },
    { sheetName: "Example", skipReason: "Template guide sheet. It is not converted." },
    { sheetName: "Instructions", skipReason: "Template guide sheet. It is not converted." },
    { sheetName: "Lists", skipReason: "Template guide sheet. It is not converted." },
    { sheetName: "March", skipReason: null }
  ]);
});

test("a valid sheet is ready with its DAT filename", () => {
  const source = dataOnlySource([headings("1601EQ"), ...exampleRows("1601EQ")]);
  const job = evaluateJob({ ...source, ...BASE });
  assert.equal(job.status, "ready");
  assert.equal(job.sourceRows, 2);
  assert.equal(job.result?.filename, "1112223330000032026" + "1601EQ.DAT");
  assert.equal(job.result?.detailCount, 2);
});

test("an untouched template Data sheet is an error, not an empty file", () => {
  const workbook = XLSX.read(buildTemplate(XLSX, "1601EQ"), { type: "array" });
  const matrix = XLSX.utils.sheet_to_json<Cell[]>(workbook.Sheets.Data!, { header: 1, raw: true, defval: "", blankrows: true });
  const job = evaluateJob({ ...dataOnlySource(matrix), ...BASE });
  assert.equal(job.status, "errors");
  assert.deepEqual(job.errors, ["No valid detail rows were found in the selected worksheet."]);
});

test("an empty worksheet and invalid rows are errors", () => {
  assert.deepEqual(evaluateJob({ ...dataOnlySource([]), ...BASE }).errors, ["The worksheet is empty."]);
  const [first] = exampleRows("1601EQ");
  const bad = [...first!];
  bad[0] = "12345";
  const job = evaluateJob({ ...dataOnlySource([headings("1601EQ"), bad]), ...BASE });
  assert.equal(job.status, "errors");
  assert.match(job.errors.join("\n"), /Row 2: Vendor TIN must contain exactly 9 digits/);
});

test("ambiguous column headings are errors in a batch", () => {
  const names = headings("1601EQ");
  names[0] = "Vendor TlN";
  const job = evaluateJob({ ...dataOnlySource([names, ...exampleRows("1601EQ")]), ...BASE });
  assert.equal(job.status, "errors");
  assert.match(job.errors[0]!, /Column "Vendor TlN" may be tin/);
});

test("detectForm reads the template's Instructions title, then the sheet name, then the default", () => {
  const workbook = XLSX.read(buildTemplate(XLSX, "SJ"), { type: "array" });
  const title = workbook.Sheets.Instructions!.A1?.v;
  assert.equal(detectForm({ sheetName: "Data", instructionsTitle: title, fallback: "GJ" }), "SJ");
  assert.equal(detectForm({ sheetName: " pj ", instructionsTitle: undefined, fallback: "GJ" }), "PJ");
  assert.equal(detectForm({ sheetName: "March", instructionsTitle: "Some other title", fallback: "GJ" }), "GJ");
});

test("a source row that does not become a detail record is a reconciliation error", () => {
  // A row with only a value under an unrecognised extra column is non-blank in the
  // worksheet but has no mapped values; buildDat rejects it rather than dropping it.
  const names = [...headings("GJ"), "Notes"];
  const rows = [[...exampleRows("GJ")[0]!, ""], ["", "", "", "", "", "", "", "remark only"]];
  const job = evaluateJob({ ...dataOnlySource([names, ...rows]), reportType: "GJ", period: "2026-03", agent: AGENT });
  assert.equal(job.status, "errors");
  assert.equal(job.sourceRows, 2);
});

test("jobs producing the same DAT filename are flagged", () => {
  const duplicates = duplicateFilenameJobs([
    { id: "a", filename: "X.DAT" },
    { id: "b", filename: "Y.DAT" },
    { id: "c", filename: "X.DAT" },
    { id: "d", filename: null }
  ]);
  assert.deepEqual([...duplicates].sort(), ["a", "c"]);
});
