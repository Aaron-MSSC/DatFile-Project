// Batch conversion core (Milestones Phase 4). Pure functions: the browser
// screen (client/batch-client.ts) reads workbooks and releases downloads;
// everything here is testable in Node.
import { buildDat, getColumnSuggestions } from "./converter.ts";
import { GUIDE_SHEETS, TEMPLATE_REPORT_TYPES, TEMPLATE_TITLE_PREFIX } from "./templates.ts";
import { isWorksheetForm } from "./final-tax.ts";

/** Forms a batch can convert: DAT forms only. 0619-F and 2306 worksheets are made in the Converter. */
export const BATCH_REPORT_TYPES = TEMPLATE_REPORT_TYPES.filter((type) => !isWorksheetForm(type));
import { countNonBlankRows } from "./ui-helpers.ts";
import type { AgentInfo, BuildDatResult, Cell } from "./types.ts";

export type DataOnlySource = { headers: string[]; rows: Cell[][]; rowNumbers: number[] };

/**
 * Excel data-only layout: the first non-blank row is the header row and
 * every row below it is data. Row numbers are 1-based worksheet rows.
 */
export function dataOnlySource(matrix: readonly unknown[]): DataOnlySource {
  const headerIndex = matrix.findIndex((values) =>
    Array.isArray(values) && values.some((value) => String(value ?? "").trim() !== "")
  );
  if (headerIndex < 0) return { headers: [], rows: [], rowNumbers: [] };
  // Cast: the header row was found above, and sheet_to_json({ header: 1 }) gives arrays of cells.
  const headers = (matrix[headerIndex] as Cell[]).map((value) => String(value ?? "").trim());
  const rows = matrix.slice(headerIndex + 1).map((row) => (Array.isArray(row) ? row as Cell[] : []));
  return { headers, rows, rowNumbers: rows.map((_, index) => headerIndex + index + 2) };
}

export type SheetPlan = { sheetName: string; skipReason: string | null };

const GUIDE_SHEET_SET = new Set<string>(GUIDE_SHEETS);

/** One entry per worksheet. Template guide sheets are listed as skipped, not dropped. */
export function planSheets(sheetNames: readonly string[]): SheetPlan[] {
  return sheetNames.map((sheetName) => ({
    sheetName,
    skipReason: GUIDE_SHEET_SET.has(sheetName)
      ? "Template guide sheet. It is not converted."
      : null
  }));
}

export type JobEvaluation = {
  status: "ready" | "errors";
  errors: string[];
  result: BuildDatResult | null;
  /** Non-blank data rows in the worksheet. */
  sourceRows: number;
};

/**
 * Validates one worksheet with the converter. Ambiguous column headings
 * need the user's confirmation, which only the single-file wizard asks for,
 * so in a batch they are errors.
 */
export function evaluateJob(input: DataOnlySource & { reportType: string; period: string; agent: AgentInfo }): JobEvaluation {
  const sourceRows = countNonBlankRows(input.rows);
  if (!input.headers.length) {
    return { status: "errors", errors: ["The worksheet is empty."], result: null, sourceRows };
  }
  const suggestions = getColumnSuggestions(input.headers, input.reportType);
  if (suggestions.length) {
    return {
      status: "errors",
      errors: suggestions.map((item) =>
        `Column "${String(item.sourceHeader)}" may be ${item.field}. Rename the heading, or convert this sheet in the Converter to confirm the mapping.`),
      result: null,
      sourceRows
    };
  }
  const result = buildDat(input);
  if (result.errors.length) {
    return { status: "errors", errors: result.errors, result: null, sourceRows };
  }
  // Source-to-DAT reconciliation (AGENTS.md §6): every non-blank row must be a detail record.
  if (result.detailCount !== sourceRows) {
    return {
      status: "errors",
      errors: [`The DAT file would have ${result.detailCount} detail record(s) but the worksheet has ${sourceRows} data row(s).`],
      result: null,
      sourceRows
    };
  }
  return { status: "ready", errors: [], result, sourceRows };
}

/**
 * The form for a worksheet: the form named on a converter template's
 * Instructions sheet, else a sheet named exactly like a form code (for
 * example "SJ"), else the batch default. The user can change it per row.
 */
export function detectForm({ sheetName, instructionsTitle, fallback }: {
  sheetName: string;
  instructionsTitle: unknown;
  fallback: string;
}): string {
  const title = String(instructionsTitle ?? "");
  if (title.startsWith(TEMPLATE_TITLE_PREFIX)) {
    const code = title.slice(TEMPLATE_TITLE_PREFIX.length).split(" ")[0] ?? "";
    if (BATCH_REPORT_TYPES.includes(code)) return code;
  }
  const name = sheetName.trim().toUpperCase();
  return BATCH_REPORT_TYPES.includes(name) ? name : fallback;
}

/** Ids of jobs whose DAT filename another job in the batch also produces. */
export function duplicateFilenameJobs(jobs: readonly { id: string; filename: string | null }[]): Set<string> {
  const byName = new Map<string, string[]>();
  for (const job of jobs) {
    if (!job.filename) continue;
    byName.set(job.filename, [...(byName.get(job.filename) ?? []), job.id]);
  }
  return new Set([...byName.values()].filter((ids) => ids.length > 1).flat());
}
