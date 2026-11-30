import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import {
  LEDGER_COLUMNS,
  SLSP_COLUMNS,
  VALID_ATC_CODES,
  buildDat,
  findColumns,
  getRequiredColumns,
  normalizeHeader
} from "../shared/converter.ts";
import {
  GUIDE_SHEETS,
  TEMPLATE_REPORT_TYPES,
  buildTemplate,
  exampleRows,
  templateColumns,
  templateFilename
} from "../shared/templates.ts";
import { buildWorksheet, isWorksheetForm } from "../shared/final-tax.ts";
import type { Cell } from "../shared/types.ts";

const AGENT = { tin: "111222333", branch: "0000", rdo: "050", name: "SAMPLE AGENT CORP" };
const ALPHALIST = ["1600VT", "1601EQ", "1601FQ", "0619F", "2306", "2550M", "2550Q"];

function sheetXml(bytes: Uint8Array, part: string): string {
  const cfb = XLSX.CFB.read(bytes, { type: "array" });
  const entry = XLSX.CFB.find(cfb, part);
  assert.ok(entry, `${part} exists`);
  return new TextDecoder().decode(entry.content);
}

test("every template heading resolves to its own field and no other", () => {
  for (const type of TEMPLATE_REPORT_TYPES) {
    const columns = templateColumns(type);
    const headings = columns.map((column) => `${column.heading}${column.required ? " *" : ""}`);
    const aliases = LEDGER_COLUMNS[type] || SLSP_COLUMNS[type];
    if (aliases) {
      for (const [index, column] of columns.entries()) {
        const normalized = normalizeHeader(headings[index]);
        const owners: string[] = Object.entries(aliases).filter(([, list]) => list.includes(normalized)).map(([field]) => field);
        assert.deepEqual(owners, [column.field], `${type} ${column.heading}`);
      }
    } else {
      const found = findColumns(headings) as Record<string, number>;
      for (const [index, column] of columns.entries()) {
        assert.equal(found[column.field], index, `${type} ${column.heading}`);
      }
    }
  }
});

test("required markers match the converter's required columns", () => {
  for (const type of TEMPLATE_REPORT_TYPES) {
    const required = templateColumns(type).filter((column) => column.required).map((column) => column.field).sort();
    assert.deepEqual(required, [...getRequiredColumns(type)].sort(), type);
  }
});

test("template workbook has Data, Example, Instructions and a hidden Lists sheet", () => {
  const bytes = buildTemplate(XLSX, "1601EQ");
  const workbook = XLSX.read(bytes, { type: "array" });
  assert.deepEqual(workbook.SheetNames, ["Data", ...GUIDE_SHEETS]);
  assert.equal(workbook.Workbook?.Sheets?.[3]?.Hidden, 1);
  const data = XLSX.utils.sheet_to_json<Cell[]>(workbook.Sheets.Data!, { header: 1 });
  assert.equal(data.length, 1, "Data sheet holds only the header row");
  assert.equal(data[0]![0], "Vendor TIN *");
  const lists = XLSX.utils.sheet_to_json<Cell[]>(workbook.Sheets.Lists!, { header: 1 });
  assert.equal(lists.length - 1, VALID_ATC_CODES.size);
  assert.equal(templateFilename("1601EQ"), "BIR-1601EQ-template.xlsx");
});

test("example rows convert without errors for every form", () => {
  for (const type of TEMPLATE_REPORT_TYPES) {
    const workbook = XLSX.read(buildTemplate(XLSX, type), { type: "array", cellDates: true });
    const matrix = XLSX.utils.sheet_to_json<Cell[]>(workbook.Sheets.Example!, { header: 1, raw: true, defval: "" });
    const [headers, ...rows] = matrix;
    const build = isWorksheetForm(type) ? (input: Parameters<typeof buildDat>[0]) => buildWorksheet(null, input) : buildDat;
    const result = build({
      headers: headers!.map(String),
      rows,
      rowNumbers: rows.map((_, index) => index + 2),
      reportType: type,
      period: "2026-03",
      agent: AGENT
    });
    assert.deepEqual(result.errors, [], type);
    assert.equal(result.detailCount, 2, type);
    assert.equal(exampleRows(type).length, 2);
  }
});

test("Data sheet carries data validation, text-formatted TIN/branch and a frozen header", () => {
  for (const type of ALPHALIST) {
    const bytes = buildTemplate(XLSX, type);
    const xml = sheetXml(bytes, "/xl/worksheets/sheet1.xml");
    assert.match(xml, /<dataValidation type="list"[^>]*sqref="G2:G5001"><formula1>Lists!\$A\$2:\$A\$\d+<\/formula1>/, type);
    assert.match(xml, /<dataValidation type="textLength" operator="equal"[^>]*sqref="A2:A5001"><formula1>9<\/formula1>/);
    assert.match(xml, /<dataValidation type="textLength" operator="between"[^>]*sqref="B2:B5001">/);
    assert.match(xml, /<dataValidation type="decimal" operator="between"[^>]*sqref="J2:J5001"><formula1>0<\/formula1><formula2>99.99<\/formula2>/);
    assert.match(xml, /state="frozen"/);
    // dataValidations must precede ignoredErrors (schema order).
    const validations = xml.indexOf("<dataValidations");
    const ignored = xml.indexOf("<ignoredErrors");
    assert.ok(validations > xml.indexOf("</sheetData>") && (ignored < 0 || validations < ignored));
    const styleMatch = /<col min="1" max="1" style="(\d+)"/.exec(xml);
    assert.ok(styleMatch, "TIN column has a style");
    const styles = sheetXml(bytes, "/xl/styles.xml");
    const cellXfs = styles.slice(styles.indexOf("<cellXfs"), styles.indexOf("</cellXfs>"));
    const xfList = cellXfs.match(/<xf [^>]*\/>/g)!;
    assert.match(xfList[Number(styleMatch[1])]!, /numFmtId="49"/);
  }
  const sj = sheetXml(buildTemplate(XLSX, "SJ"), "/xl/worksheets/sheet1.xml");
  assert.match(sj, /type="textLength" operator="equal"/, "SJ customer TIN validated");
});

test("unsupported forms have no template", () => {
  assert.throws(() => buildTemplate(XLSX, "2307"), /No Excel template is available for 2307/);
  assert.throws(() => templateColumns("SLSP"), /No Excel template/);
});
