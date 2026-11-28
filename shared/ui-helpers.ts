// Pure, DOM-free helpers for the converter UI (pre-flight grid, totals cards,
// reconciliation summary). They only read converter output; they never change
// conversion results and never compute DAT totals themselves.

type RowError = { label: string | null; message: string };

/** Values shown in the reconciliation summary; all optional, rendered as text. */
type ReconciliationInfo = {
  generatedAt?: unknown;
  operator?: unknown;
  reportType?: unknown;
  reportTitle?: unknown;
  period?: unknown;
  sourceMode?: string;
  sourceName?: unknown;
  sheetName?: unknown;
  filename?: unknown;
  docControlNo?: unknown;
  datSha256?: unknown;
  sourceRows?: unknown;
  detailCount?: unknown;
  summary?: unknown;
  reconciliation?: unknown;
};

  // Error labels used by converter.ts, mapped to the column keys its
  // `columns` result uses (findColumns / ledgerColumns).
  const ERROR_LABEL_FIELDS = ([
    ["Vendor TIN", "tin"],
    ["Taxpayer Identification No.", "tin"],
    ["Branch Code", "branch"],
    ["Company Name", "registeredName"],
    ["Last Name", "lastName"],
    ["First Name", "firstName"],
    ["Middle Name", "middleName"],
    ["ATC", "atc"],
    ["Nature of Income", "nature"],
    ["Income Payment", "income"],
    ["Tax Rate", "rate"],
    ["Tax Amount", "withheld"],
    ["Reporting Month", "reportingMonth"],
    ["Reporting Period", "reportingPeriod"],
    ["Account", "account"],
    ["GL Account", "account"],
    ["GL Account Name", "accountName"],
    ["Activity", "action"],
    ["Check No.", "checkNo"],
    ["Customer Name", "customer"],
    ["Description", "description"],
    ["Item Description", "description"],
    ["Details", "details"],
    ["Document No.", "docNo"],
    ["Journal Entry No.", "journalEntry"],
    ["Module", "module"],
    ["Reference No.", "reference"],
    ["Supplier Name", "supplier"],
    ["Transaction No.", "transNo"],
    ["UOM", "uom"],
    ["User Code", "userCode"],
    ["Username", "username"],
    ["Warehouse", "warehouse"],
    ["Date", "date"],
    ["Generated Date & Time", "datetime"],
    ["Posting Date", "postingDate"],
    ["Amount", "amount"],
    ["Balance", "balance"],
    ["Credit", "credit"],
    ["Debit", "debit"],
    ["Discount", "discount"],
    ["Discount Amount", "discount"],
    ["Gross Amount", "grossAmount"],
    ["Net Amount", "net"],
    ["Net Sales", "net"],
    ["Price", "price"],
    ["Quantity", "quantity"],
    ["Vatable Amount", "taxBase"],
    ["Total", "total"],
    ["VAT Amount", "vat"],
    ["VAT Exempt Amount", "vatExempt"],
    ["Zero Rated Amount", "vatZero"],
    ["Withholding Amount", "withholding"]
  ] satisfies [string, string][]).sort((left, right) => right[0].length - left[0].length);

  const SOURCE_MODE_LABELS: Record<string, string> = {
    "data-only": "Excel · Data only",
    "bir-report": "Excel · BIR report layout",
    "sql-json": "Data pull · SQL→JSON",
    "sap-pull": "Data pull · SAP Business One"
  };

  function matchLabel(message: unknown): { label: string; field: string } | null {
    const text = String(message ?? "");
    for (const [label, field] of ERROR_LABEL_FIELDS) {
      if (text === label || text.startsWith(`${label} `)) {
        return { label, field };
      }
    }
    return null;
  }

  function parseConverterErrors(errors: unknown): { general: string[]; rows: Map<number, RowError[]>; total: number } {
    const list = Array.isArray(errors) ? errors : [];
    const general: string[] = [];
    const rows = new Map<number, RowError[]>();
    for (const raw of list) {
      const text = String(raw ?? "");
      const match = /^Row (\d+): ([\s\S]*)$/.exec(text);
      if (!match) {
        general.push(text);
        continue;
      }
      const row = Number(match[1]);
      // Non-null: capture group 2 is not optional, so it is set whenever the regex matched.
      const message = match[2]!;
      const matched = matchLabel(message);
      if (!rows.has(row)) rows.set(row, []);
      // Non-null: the line above created the entry when it was missing.
      rows.get(row)!.push({ label: matched ? matched.label : null, message });
    }
    return { general, rows, total: list.length };
  }

  function resolveErrorField(message: unknown): string | null {
    const matched = matchLabel(message);
    return matched ? matched.field : null;
  }

  function resolveErrorColumn(message: unknown, columns: Record<string, number> | null | undefined): number {
    const field = resolveErrorField(message);
    if (!field || !columns || typeof columns[field] !== "number") return -1;
    return columns[field] >= 0 ? columns[field] : -1;
  }

  function extractTotals(summary: unknown): { label: string; value: string }[] {
    const totals: { label: string; value: string }[] = [];
    const pattern = /Total\s+([A-Za-z][A-Za-z ]*?)\s+(-?[\d,]+\.\d{2})/g;
    for (const match of String(summary ?? "").matchAll(pattern)) {
      // Non-null: both capture groups are not optional, so they are set on every match.
      totals.push({ label: match[1]!.trim(), value: match[2]! });
    }
    return totals;
  }

  function countNonBlankRows(rows: unknown): number {
    if (!Array.isArray(rows)) return 0;
    return rows.filter((row) =>
      Array.isArray(row) && row.some((value) => value !== null && value !== undefined && String(value).trim() !== "")
    ).length;
  }

  function buildReconciliationRows(info: ReconciliationInfo | null | undefined): string[][] {
    const data: ReconciliationInfo = info || {};
    const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));
    const rows: string[][] = [
      ["Generated at", text(data.generatedAt)],
      ["Operator", text(data.operator)],
      ["Report type", text(data.reportType)],
      ["Report title", text(data.reportTitle)],
      ["Return period", text(data.period)],
      // Cast: an undefined sourceMode reads SOURCE_MODE_LABELS["undefined"] (no label), exactly as in JS.
      ["Source mode", SOURCE_MODE_LABELS[data.sourceMode as string] || text(data.sourceMode)],
      ["Source", text(data.sourceName)],
      ["Worksheet / dataset", text(data.sheetName)],
      ["DAT filename", text(data.filename)],
      ...(data.docControlNo ? [["Doc Control No.", text(data.docControlNo)]] : []),
      ...(data.datSha256 ? [["DAT SHA-256", text(data.datSha256)]] : []),
      ["Source records (non-blank rows)", text(data.sourceRows)],
      ["DAT detail records", text(data.detailCount)]
    ];
    for (const total of extractTotals(data.summary)) {
      rows.push([`Total ${total.label}`, total.value]);
    }
    if (data.reconciliation) {
      rows.push(["Reconciliation", text(data.reconciliation)]);
    }
    rows.push([
      "Note",
      "Generated by the DAT File Converter for accounting documentation. This is not a BIR compliance certification; validate the DAT file with the official BIR validation module."
    ]);
    return rows;
  }

  // Record count and line-ending check of a generated DAT file (Phase 8.1).
  // The converter joins records with CRLF and writes no trailing line break.
  function datFileFacts(text: unknown): { recordCount: number; lineEndings: string } {
    const value = typeof text === "string" ? text : "";
    if (!value) return { recordCount: 0, lineEndings: "NONE" };
    const crlf = (value.match(/\r\n/g) || []).length;
    const lf = (value.match(/\n/g) || []).length;
    const cr = (value.match(/\r/g) || []).length;
    const body = value.replace(/(\r\n|\n|\r)$/, "");
    const recordCount = body ? body.split(/\r\n|\n|\r/).length : 0;
    let lineEndings = "NONE";
    if (lf || cr) {
      lineEndings = crlf === lf && crlf === cr ? "CRLF" : cr === 0 ? "LF" : "MIXED";
    }
    return { recordCount, lineEndings };
  }

  // Canonical, order-independent text of the SAP documents included in a
  // conversion: one "objectType:docEntry:sourceHash" line each, sorted. Its
  // SHA-256 is the SAP source fingerprint. No TINs or names are included.
  function sapDocumentListText(documents: unknown): string {
    return (Array.isArray(documents) ? documents : [])
      .filter((item) => item && item.included)
      .map((item) => `${item.objectType}:${item.docEntry}:${item.sourceHash || ""}`)
      .sort()
      .join("\n");
  }

  function toCsv(rows: unknown): string {
    const escape = (value: unknown) => {
      const text = value === null || value === undefined ? "" : String(value);
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, "\"\"")}"` : text;
    };
    return (Array.isArray(rows) ? rows : [])
      .map((row) => row.map(escape).join(",") + "\r\n")
      .join("");
  }

export {
  ERROR_LABEL_FIELDS,
  parseConverterErrors,
  resolveErrorField,
  resolveErrorColumn,
  extractTotals,
  countNonBlankRows,
  buildReconciliationRows,
  datFileFacts,
  sapDocumentListText,
  toCsv
};
