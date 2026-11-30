// Final withholding tax worksheets (approved 29 November 2026). BIR has no DAT
// format for 0619-F (filed in eBIRForms/eFPS) or 2306 (a certificate issued to
// each payee), so these produce Excel worksheets instead of DAT files:
//   0619F — monthly remittance totals per ATC and rate, to key into 0619-F;
//   2306  — certificate data per payee, ATC and rate for the quarter.
// Rows are validated with the same alphalist rules as 1601-FQ (validateAlphalist).
// SheetJS is passed in; pass null to validate only (pre-flight).
import { validateAlphalist } from "./converter.ts";
import type { AlphalistDetail } from "./converter.ts";
import type { BuildDatInput, BuildDatResult } from "./types.ts";

type Xlsx = typeof import("xlsx");

/** Quarterly forms are listed in QUARTERLY_ALPHALIST (converter.ts): 2306 is quarterly, 0619F monthly. */
export type WorksheetForm = { title: string; fileSuffix: string };

export const WORKSHEET_FORMS: Record<string, WorksheetForm> = {
  "0619F": { title: "Monthly Remittance of Final Income Taxes Withheld (0619-F worksheet)", fileSuffix: "0619F-remittance" },
  "2306": { title: "Certificate of Final Tax Withheld at Source (2306 certificate data)", fileSuffix: "2306-certificates" }
};

export function isWorksheetForm(reportType: string): boolean {
  return Object.hasOwn(WORKSHEET_FORMS, reportType);
}

export type WorksheetResult = BuildDatResult & { bytes?: Uint8Array };

const NOT_A_FILING = "This worksheet is not a BIR filing and is not sent to BIR. It holds the figures needed to complete the form.";

function money(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

function cents(value: number): string {
  return (value / 100).toFixed(2);
}

function formatTin(tin: string, branch: string): string {
  return `${tin.slice(0, 3)}-${tin.slice(3, 6)}-${tin.slice(6, 9)}-${branch}`;
}

/** Calendar quarter (1-4) and month within the quarter (0-2) of an MM/YYYY period. */
function quarterOf(period: string): { year: number; quarter: number; monthIndex: number } {
  const [month, year] = period.split("/").map(Number) as [number, number];
  return { year, quarter: Math.floor((month - 1) / 3) + 1, monthIndex: (month - 1) % 3 };
}

function quarterRange(period: string): { from: string; to: string } {
  const { year, quarter } = quarterOf(period);
  const firstMonth = (quarter - 1) * 3 + 1;
  const lastMonth = firstMonth + 2;
  const lastDay = new Date(year, lastMonth, 0).getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return { from: `${pad(firstMonth)}/01/${year}`, to: `${pad(lastMonth)}/${pad(lastDay)}/${year}` };
}

type Group = { key: string; rows: AlphalistDetail[]; income: number; withheld: number };

function groupBy(details: AlphalistDetail[], keyOf: (row: AlphalistDetail) => string): Group[] {
  const groups = new Map<string, Group>();
  for (const row of details) {
    const key = keyOf(row);
    const group = groups.get(key) ?? { key, rows: [], income: 0, withheld: 0 };
    group.rows.push(row);
    group.income += row.income;
    group.withheld += row.withheld;
    groups.set(key, group);
  }
  return [...groups.values()];
}

function agentRows(agent: { tin: string; branch: string; rdo: string; name: string }, periodLabel: string, periodValue: string): unknown[][] {
  return [
    ["Withholding agent", agent.name],
    ["TIN", formatTin(agent.tin, agent.branch)],
    ["RDO code", agent.rdo],
    [periodLabel, periodValue]
  ];
}

const PAYEE_HEADINGS = ["Payee TIN", "Registered name", "Last name", "First name", "Middle name"];

function payeeCells(row: AlphalistDetail): unknown[] {
  return [formatTin(row.tin, row.branch), row.name, row.lastName, row.firstName, row.middleName];
}

function toBytes(xlsx: Xlsx, workbook: import("xlsx").WorkBook): Uint8Array {
  const written = xlsx.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  return new Uint8Array(written);
}

function build0619F(xlsx: Xlsx, details: AlphalistDetail[], agent: { tin: string; branch: string; rdo: string; name: string }, period: string): Uint8Array {
  const byAtc = groupBy(details, (row) => `${row.atc}|${row.rate}`)
    .sort((a, b) => a.key.localeCompare(b.key));
  const totalIncome = details.reduce((sum, row) => sum + row.income, 0);
  const totalWithheld = details.reduce((sum, row) => sum + row.withheld, 0);

  const summary: unknown[][] = [
    ["BIR Form 0619-F · Monthly Remittance of Final Income Taxes Withheld · worksheet"],
    [NOT_A_FILING],
    [],
    ...agentRows(agent, "Month", period),
    [],
    ["ATC", "Tax rate (%)", "Tax base", "Tax withheld", "Payee records"],
    ...byAtc.map((group) => {
      // Non-null: every group has at least one row.
      const first = group.rows[0]!;
      return [first.atc, money(first.rate), money(group.income), money(group.withheld), group.rows.length];
    }),
    ["Total", "", money(totalIncome), money(totalWithheld), details.length]
  ];
  const payees: unknown[][] = [
    [...PAYEE_HEADINGS, "ATC", "Tax rate (%)", "Tax base", "Tax withheld", "Source row"],
    ...details.map((row) => [...payeeCells(row), row.atc, money(row.rate), money(row.income), money(row.withheld), row.rowNumber])
  ];

  const workbook = xlsx.utils.book_new();
  const summarySheet = xlsx.utils.aoa_to_sheet(summary);
  summarySheet["!cols"] = [{ wch: 20 }, { wch: 40 }, { wch: 16 }, { wch: 16 }, { wch: 14 }];
  xlsx.utils.book_append_sheet(workbook, summarySheet, "Remittance");
  const payeeSheet = xlsx.utils.aoa_to_sheet(payees);
  payeeSheet["!cols"] = [{ wch: 18 }, { wch: 36 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 8 }, { wch: 12 }, { wch: 16 }, { wch: 16 }, { wch: 10 }];
  xlsx.utils.book_append_sheet(workbook, payeeSheet, "Payees");
  return toBytes(xlsx, workbook);
}

function build2306(xlsx: Xlsx, details: AlphalistDetail[], agent: { tin: string; branch: string; rdo: string; name: string }, period: string): { bytes: Uint8Array; certificates: number } {
  const range = quarterRange(period);
  const groups = groupBy(details, (row) => `${row.tin}|${row.branch}|${row.atc}|${row.rate}`)
    .sort((a, b) => a.key.localeCompare(b.key));
  const payeeCount = new Set(details.map((row) => `${row.tin}|${row.branch}`)).size;

  const rows: unknown[][] = groups.map((group) => {
    // Non-null: every group has at least one row.
    const first = group.rows[0]!;
    const months = [0, 0, 0];
    let unassigned = false;
    for (const row of group.rows) {
      if (row.reportingMonth) months[quarterOf(row.reportingMonth).monthIndex]! += row.income;
      else unassigned = true;
    }
    const monthCells = unassigned ? ["", "", ""] : months.map(money);
    return [...payeeCells(first), range.from, range.to, first.atc, first.nature, money(first.rate), ...monthCells, money(group.income), money(group.withheld)];
  });

  const sheet: unknown[][] = [
    ["BIR Form 2306 · Certificate of Final Tax Withheld at Source · certificate data"],
    [NOT_A_FILING],
    [],
    ...agentRows(agent, "Period", `${range.from} to ${range.to}`),
    [],
    [...PAYEE_HEADINGS, "Period from", "Period to", "ATC", "Nature of income", "Tax rate (%)", "1st month income", "2nd month income", "3rd month income", "Total income", "Tax withheld"],
    ...rows
  ];
  const notes: unknown[][] = [
    ["Notes"],
    ["One row per payee, ATC and tax rate for the quarter. A payee with several ATCs has several rows."],
    ["Monthly income columns are filled only when every source row of that payee and ATC has a Reporting Month. Otherwise only the total is given."],
    ["Payor and payee addresses are not in the source columns. Add them when preparing each certificate."],
    [`${payeeCount} payee(s), ${groups.length} certificate line(s), from ${details.length} source row(s).`]
  ];

  const workbook = xlsx.utils.book_new();
  const dataSheet = xlsx.utils.aoa_to_sheet(sheet);
  dataSheet["!cols"] = [{ wch: 18 }, { wch: 36 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 28 }, { wch: 12 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }];
  xlsx.utils.book_append_sheet(workbook, dataSheet, "Certificates");
  const notesSheet = xlsx.utils.aoa_to_sheet(notes);
  notesSheet["!cols"] = [{ wch: 110 }];
  xlsx.utils.book_append_sheet(workbook, notesSheet, "Notes");
  return { bytes: toBytes(xlsx, workbook), certificates: groups.length };
}

/**
 * Validates the rows and, when xlsx is given, builds the worksheet. The
 * result has the shape of a buildDat result (errors, filename, detailCount,
 * summary, totals) plus the workbook bytes; text is always "".
 */
export function buildWorksheet(xlsx: Xlsx | null, input: BuildDatInput): WorksheetResult {
  const form = WORKSHEET_FORMS[input.reportType];
  if (!form) return { errors: ["Choose a supported reporting type."], filename: "", text: "" };
  const validated = validateAlphalist(input);
  if (validated.errors.length || !validated.selectedPeriod) {
    return { errors: validated.errors, filename: "", text: "", columns: validated.columns };
  }
  const { details, agent, selectedPeriod } = validated;
  const totalIncome = details.reduce((sum, row) => sum + row.income, 0);
  const totalWithheld = details.reduce((sum, row) => sum + row.withheld, 0);

  const notices = [NOT_A_FILING];
  if (input.reportType === "0619F" && quarterOf(selectedPeriod.formatted).monthIndex === 2) {
    notices.push("0619-F covers the first two months of a quarter. Taxes withheld in the third month are reported on 1601-FQ.");
  }

  const filename = `${agent.tin}${agent.branch}${selectedPeriod.filename}${form.fileSuffix}.xlsx`;
  const base: WorksheetResult = {
    errors: [],
    filename,
    text: "",
    columns: validated.columns,
    detailCount: details.length,
    totalIncome: cents(totalIncome),
    totalWithheld: cents(totalWithheld),
    summary: `${details.length} detail ${details.length === 1 ? "record" : "records"} · Total income ${cents(totalIncome)} · Total tax withheld ${cents(totalWithheld)}`,
    reportTitle: form.title,
    notices
  };
  if (!xlsx) return base;
  if (input.reportType === "0619F") {
    return { ...base, bytes: build0619F(xlsx, details, agent, selectedPeriod.formatted) };
  }
  const built = build2306(xlsx, details, agent, selectedPeriod.formatted);
  return { ...base, bytes: built.bytes };
}
