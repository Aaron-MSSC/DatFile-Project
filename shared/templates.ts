// Downloadable Excel templates (Milestones Phase 4). Each template is built
// from the converter's own column definitions, so a filled-in Data sheet is
// read by the same header matching the converter uses.
//
// SheetJS is passed in: the browser uses the global XLSX, Node tests use the
// npm package. SheetJS Community Edition cannot write data validation or
// column formats, so those are added by editing the generated sheet XML.
import {
  CANONICAL_HEADERS,
  QUARTERLY_ALPHALIST,
  SLSP_REPORTS,
  LEDGER_COLUMNS,
  REPORTS,
  VALID_ATC_CODES,
  getRequiredColumns
} from "./converter.ts";
import { WORKSHEET_FORMS } from "./final-tax.ts";

type Xlsx = typeof import("xlsx");

export type ColumnKind =
  | "tin" | "branch" | "atc" | "rate" | "amount" | "signedAmount"
  | "date" | "datetime" | "period" | "text";

export type TemplateColumn = {
  field: string;
  heading: string;
  required: boolean;
  kind: ColumnKind;
  maxLength?: number;
};

/** Forms the converter supports and the wizard offers (CDJ/GJB/GLB are aliases of DJ/GJ/GL). */
export const TEMPLATE_REPORT_TYPES = [
  "1600VT", "1601EQ", "1601FQ", "0619F", "2306", "2550M", "2550Q",
  "SLS", "SLP",
  "AT", "CRB", "DJ", "CMJ", "DMJ", "GJ", "GL", "IJ", "PJ", "SJ"
];

/** Sheets a template adds besides Data. They are never converted. */
export const GUIDE_SHEETS = ["Example", "Instructions", "Lists"] as const;

/** First words of the Instructions sheet title; the batch screen reads the form code after it. */
export const TEMPLATE_TITLE_PREFIX = "BIR DAT converter template · ";

/** Data rows that carry the column formats and data validation. */
const TEMPLATE_ROWS = 5000;

// Ledger headings. Each must normalise to an alias of its own field in
// LEDGER_COLUMNS; test/templates.test.ts checks every form.
const LEDGER_HEADINGS: Record<string, string> = {
  datetime: "Date and Time",
  userCode: "User Code",
  username: "Username",
  module: "Module",
  action: "Activity",
  reference: "Reference No",
  postingDate: "Posting Date",
  details: "Details",
  amount: "Amount",
  date: "Date",
  customer: "Customer Name",
  supplier: "Supplier Name",
  journalEntry: "Journal Entry No",
  checkNo: "Check No",
  account: "GL Account Code",
  accountName: "GL Account Name",
  debit: "Debit",
  credit: "Credit",
  description: "Description",
  discount: "Discount",
  vat: "VAT Amount",
  withholding: "Withholding Amount",
  net: "Net Sales",
  docNo: "Document No",
  transNo: "Transaction No",
  balance: "Balance",
  warehouse: "Warehouse",
  quantity: "Quantity",
  uom: "UOM",
  price: "Unit Price",
  total: "Total",
  grossAmount: "Gross Amount",
  taxBase: "Vatable Amount",
  vatExempt: "VAT Exempt Amount",
  vatZero: "Zero Rated Amount",
  reportingPeriod: "Reporting Period"
};

const CUSTOMER_FORMS = new Set(["CMJ", "SJ"]);

function ledgerHeading(reportType: string, field: string): string {
  const party = CUSTOMER_FORMS.has(reportType) ? "Customer" : "Vendor";
  if (field === "tin") return `${party} TIN`;
  if (field === "name") return `${party} Name`;
  if (field === "address") return `${party} Address`;
  if (field === "net" && (reportType === "PJ" || reportType === "SJ")) return "Net Amount";
  if (field === "description" && reportType === "IJ") return "Item Description";
  // Non-null: every LEDGER_COLUMNS field other than tin/name/address has a heading (checked by tests).
  return LEDGER_HEADINGS[field]!;
}

const LEDGER_AMOUNT_FIELDS = new Set([
  "debit", "credit", "amount", "discount", "vat", "withholding", "net", "balance",
  "quantity", "price", "total", "grossAmount", "taxBase", "vatExempt", "vatZero"
]);

function ledgerKind(reportType: string, field: string): ColumnKind {
  if (field === "tin") return "tin";
  if (field === "date" || field === "postingDate") return "date";
  if (field === "datetime") return "datetime";
  if (field === "reportingPeriod") return "period";
  if (field === "amount" && reportType === "AT") return "signedAmount";
  if (LEDGER_AMOUNT_FIELDS.has(field)) return "amount";
  return "text";
}

const ALPHALIST_KINDS: Record<string, [ColumnKind, number?]> = {
  tin: ["tin"],
  branch: ["branch"],
  registeredName: ["text", 50],
  lastName: ["text", 30],
  firstName: ["text", 30],
  middleName: ["text", 30],
  atc: ["atc"],
  nature: ["text", 50],
  income: ["amount"],
  rate: ["rate"],
  withheld: ["amount"]
};

function isAlphalist(reportType: string): boolean {
  return Object.hasOwn(REPORTS, reportType) || Object.hasOwn(WORKSHEET_FORMS, reportType);
}

// SLSP headings and order follow the "Sample Excel File" of the Sales and
// Purchase Transaction layouts in Documentation/Documentation.pdf.
const SLSP_TEMPLATE: Record<string, [field: string, heading: string][]> = {
  SLS: [["tin", "client_TIN"], ["registeredName", "companyName"], ["lastName", "lastName"], ["firstName", "firstName"], ["middleName", "middleName"],
    ["address1", "address1"], ["address2", "address2"], ["exempt", "exempt"], ["zeroRated", "zeroRated"], ["taxBase", "taxableNetofVat"],
    ["vatRate", "vatRate"], ["outputVat", "outputVat"], ["totalSales", "totalSales"], ["grossTaxable", "grossTaxable"]],
  SLP: [["tin", "Vendor_TIN"], ["registeredName", "companyName"], ["lastName", "lastName"], ["firstName", "firstName"], ["middleName", "middleName"],
    ["address1", "address1"], ["address2", "address2"], ["exempt", "exempt"], ["zeroRated", "zeroRated"], ["services", "services"],
    ["capitalGoods", "capitalGoods"], ["otherGoods", "otherThancapitalGoods"], ["taxBase", "taxableNetofVat"], ["vatRate", "vatRate"],
    ["inputVat", "inputVat"], ["totalPurchases", "totalPurchases"]]
};

function slspKind(field: string): [ColumnKind, number?] {
  if (field === "tin") return ["tin"];
  if (field === "registeredName") return ["text", 50];
  if (field === "lastName" || field === "firstName" || field === "middleName") return ["text", 30];
  if (field === "address1" || field === "address2") return ["text"];
  if (field === "vatRate") return ["rate"];
  return ["signedAmount"];
}

/** Final withholding tax forms; their examples use final-tax ATCs from the validator reference. */
const FINAL_TAX_FORMS = new Set(["1601FQ", "0619F", "2306"]);

function assertSupported(reportType: string): void {
  if (!TEMPLATE_REPORT_TYPES.includes(reportType)) {
    throw new Error(`No Excel template is available for ${reportType}.`);
  }
}

/** Columns of the template Data sheet, in DAT field order. */
export function templateColumns(reportType: string): TemplateColumn[] {
  assertSupported(reportType);
  const required = new Set(getRequiredColumns(reportType));

  if (isAlphalist(reportType)) {
    const columns: TemplateColumn[] = CANONICAL_HEADERS.map(([field, heading]) => {
      // Non-null: ALPHALIST_KINDS lists every CANONICAL_HEADERS field.
      const [kind, maxLength] = ALPHALIST_KINDS[field]!;
      return { field, heading, required: required.has(field), kind, ...(maxLength ? { maxLength } : {}) };
    });
    columns.push({ field: "reportingMonth", heading: "Reporting Month", required: false, kind: "period" });
    return columns;
  }

  const slsp = SLSP_TEMPLATE[reportType];
  if (slsp) {
    return slsp.map(([field, heading]) => {
      const [kind, maxLength] = slspKind(field);
      return { field, heading, required: required.has(field), kind, ...(maxLength ? { maxLength } : {}) };
    });
  }

  // Non-null: every other template type is a LEDGER_COLUMNS key.
  const fields = Object.keys(LEDGER_COLUMNS[reportType]!);
  return fields.map((field) => {
    const isName = field === "name";
    return {
      field,
      heading: ledgerHeading(reportType, field),
      required: required.has(field),
      kind: ledgerKind(reportType, field),
      ...(isName ? { maxLength: 50 } : {})
    };
  });
}

export function templateFilename(reportType: string): string {
  assertSupported(reportType);
  return `BIR-${reportType}-template.xlsx`;
}

function displayHeading(column: TemplateColumn): string {
  return column.required ? `${column.heading} *` : column.heading;
}

// ----------------------------- Example rows -----------------------------

// Fictitious values only. Two rows: alphalist row 1 is a corporate payee,
// row 2 an individual payee.
const ALPHALIST_EXAMPLES: Record<string, [unknown, unknown]> = {
  tin: ["123456789", "987654321"],
  branch: ["0000", "000"],
  registeredName: ["SAMPLE TRADING CORPORATION", ""],
  lastName: ["", "DELA CRUZ"],
  firstName: ["", "JUAN"],
  middleName: ["", "SANTOS"],
  atc: ["WC158", "WI010"],
  nature: ["Sample purchase of goods", "Sample professional fee"],
  income: [10000, 20000],
  rate: [1, 5],
  withheld: [100, 1000],
  reportingMonth: ["", ""]
};

// Final-tax ATCs (marked for form 2306 in regatc.dbf) and matching amounts.
const FINAL_TAX_EXAMPLES: Record<string, [unknown, unknown]> = {
  atc: ["WC310", "WI250"],
  nature: ["Sample final tax income", "Sample final tax income"],
  income: [10000, 20000],
  rate: [20, 10],
  withheld: [2000, 2000]
};

// Fictitious values in the shape of the documentation's sample rows; totals add up.
const SLSP_EXAMPLES: Record<string, Record<string, [unknown, unknown]>> = {
  SLS: {
    tin: ["123456789", "987654321"], registeredName: ["SAMPLE CUSTOMER CORPORATION", ""], lastName: ["", "DELA CRUZ"],
    firstName: ["", "JUAN"], middleName: ["", "SANTOS"], address1: ["123 Sample Street Barangay One", ""], address2: ["Makati City Metro Manila 1200", ""],
    exempt: [0, 25100], zeroRated: [0, 200], taxBase: [100000, 50000], vatRate: [12, 12], outputVat: [12000, 6000],
    totalSales: [100000, 75300], grossTaxable: [112000, 56000]
  },
  SLP: {
    tin: ["123456789", "987654321"], registeredName: ["SAMPLE SUPPLIER CORPORATION", ""], lastName: ["", "DELA CRUZ"],
    firstName: ["", "JUAN"], middleName: ["", "SANTOS"], address1: ["456 Example Avenue Barangay Two", ""], address2: ["Pasig City Metro Manila 1600", ""],
    exempt: [0, 0], zeroRated: [0, 2000], services: [50000, 8928.57], capitalGoods: [-20000, 0], otherGoods: [5000, 0],
    taxBase: [35000, 8928.57], vatRate: [12, 12], inputVat: [4200, 1071.43], totalPurchases: [35000, 10928.57]
  }
};

const LEDGER_EXAMPLES: Record<string, [unknown, unknown]> = {
  datetime: [new Date(2026, 2, 15, 9, 30, 0), new Date(2026, 2, 16, 14, 5, 0)],
  userCode: ["USR001", "USR002"],
  username: ["sampleuser1", "sampleuser2"],
  module: ["Sales", "Purchasing"],
  action: ["Add", "Edit"],
  reference: ["REF0001", "REF0002"],
  postingDate: [new Date(2026, 2, 15), new Date(2026, 2, 16)],
  details: ["Sample entry replace with your data", "Sample entry replace with your data"],
  amount: [1120, 560],
  date: [new Date(2026, 2, 15), new Date(2026, 2, 16)],
  customer: ["SAMPLE CUSTOMER INC", "SAMPLE CLIENT CORP"],
  supplier: ["SAMPLE SUPPLIER INC", "SAMPLE VENDOR CORP"],
  journalEntry: ["JE0001", "JE0002"],
  checkNo: ["000123", ""],
  account: ["1010", "4010"],
  accountName: ["Cash in Bank", "Sales"],
  debit: [1000, 0],
  credit: [0, 1000],
  tin: ["123456789", "987654321"],
  name: ["SAMPLE PARTY ONE INC", "SAMPLE PARTY TWO CORP"],
  address: ["123 Sample Street Makati City", "456 Example Avenue Pasig City"],
  description: ["Sample entry replace with your data", "Sample entry replace with your data"],
  discount: [0, 0],
  vat: [120, 60],
  withholding: [10, 5],
  net: [1110, 555],
  docNo: ["DOC0001", "DOC0002"],
  transNo: ["TR0001", "TR0002"],
  balance: [1000, 0],
  warehouse: ["WH01", "WH01"],
  quantity: [10, 5],
  uom: ["PCS", "BOX"],
  price: [100, 50],
  total: [1000, 250],
  grossAmount: [1120, 560],
  taxBase: [1000, 500],
  vatExempt: [0, 0],
  vatZero: [0, 0],
  reportingPeriod: ["", ""]
};

/** The two fictitious rows shown on the Example sheet, in column order. */
export function exampleRows(reportType: string): unknown[][] {
  const source = SLSP_EXAMPLES[reportType] ?? (FINAL_TAX_FORMS.has(reportType)
    ? { ...ALPHALIST_EXAMPLES, ...FINAL_TAX_EXAMPLES }
    : isAlphalist(reportType) ? ALPHALIST_EXAMPLES : LEDGER_EXAMPLES);
  const columns = templateColumns(reportType);
  return [0, 1].map((row) => columns.map((column) => source[column.field]?.[row] ?? ""));
}

// ----------------------------- Instructions -----------------------------


function formatRule(reportType: string, column: TemplateColumn): string {
  switch (column.kind) {
    case "tin": return "9 digits, no dashes and no branch code. The column is formatted as text so leading zeros are kept.";
    case "branch": return "3 or 4 digits, for example 000 or 0000. Formatted as text so leading zeros are kept.";
    case "atc": return "Choose from the dropdown. Codes come from the BIR DAT validator ATC reference.";
    case "rate": return "Tax rate in percent, for example 1 for 1% or 15 for 15%. 0 to 99.99.";
    case "amount": return "Number, zero or more, up to 2 decimal places. Commas and the peso sign are accepted.";
    case "signedAmount": return "Number, up to 2 decimal places. Negative values are allowed.";
    case "date": return "Date. Excel date, MM/DD/YYYY, DD/MM/YYYY or YYYY-MM-DD.";
    case "datetime": return "Date and time, for example 03/15/2026 2:30 PM, or an Excel date-time.";
    case "period": return QUARTERLY_ALPHALIST.has(reportType)
      ? "Optional. MM/YYYY. Must fall in the quarter of the return period you select in the converter."
      : "Optional. MM/YYYY. Must match the return period you select in the converter.";
    case "text": return column.maxLength
      ? `Text, up to ${column.maxLength} characters after special characters are removed.`
      : "Text. Special characters are removed during conversion.";
  }
}

function reportTitle(reportType: string): string {
  if (Object.hasOwn(WORKSHEET_FORMS, reportType)) return `${reportType} · ${WORKSHEET_FORMS[reportType]!.title}`;
  if (isAlphalist(reportType)) return `${reportType} · ${REPORTS[reportType]!.title}`;
  if (Object.hasOwn(SLSP_REPORTS, reportType)) return `${reportType} · ${SLSP_REPORTS[reportType]!.title}`;
  return `${reportType} · Books of Accounts`;
}

function instructionRows(reportType: string): unknown[][] {
  const rows: unknown[][] = [
    [`${TEMPLATE_TITLE_PREFIX}${reportTitle(reportType)}`],
    [],
    ["How to use this template"],
    ["1. Enter your records on the Data sheet, one record per row, starting on row 2. Do not change or reorder the headings."],
    ["2. Headings ending with * must be present. Optional columns can be left blank or deleted."],
    ["3. The Example sheet shows the expected format with fictitious values. It is not converted; do not copy it into your filing."],
    ["4. In the converter, choose this form, the source mode \"Excel · Data only\" and the Data worksheet, or add the workbook to a batch."],
    ["5. Withholding agent details and the return period are entered in the converter, not in this workbook."]
  ];
  if (SLSP_TEMPLATE[reportType]) {
    rows.push(["6. Corporate customers or suppliers: fill companyName. Individuals: fill lastName, firstName and middleName."]);
    rows.push(["7. totalSales, grossTaxable, taxableNetofVat and totalPurchases are optional checks. When filled, each must equal the sum of its parts or the row is rejected."]);
    rows.push(["8. All rows must use one VAT rate; it is written once in the DAT header. Amounts may be negative for adjustments."]);
    rows.push(["9. The trade name and the two address lines of your company are entered in the converter with the agent details."]);
  }
  if (isAlphalist(reportType)) {
    rows.push(["6. Corporate payees: fill Company Name. Individual payees: fill Last Name, First Name and Middle Name."]);
  }
  rows.push([], ["Column", "Required", "Format and rules"]);
  for (const column of templateColumns(reportType)) {
    rows.push([column.heading, column.required ? "Yes" : "No", formatRule(reportType, column)]);
  }
  return rows;
}

// ----------------------------- Workbook XML -----------------------------

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

type Validation = { attrs: string; formula1?: string; formula2?: string; title: string; message: string };

function columnValidation(column: TemplateColumn, atcRange: string): Validation | null {
  switch (column.kind) {
    case "tin":
      return { attrs: 'type="textLength" operator="equal"', formula1: "9", title: "TIN", message: "Enter exactly 9 digits, with no dashes and no branch code." };
    case "branch":
      return { attrs: 'type="textLength" operator="between"', formula1: "3", formula2: "4", title: "Branch code", message: "Enter 3 or 4 digits, for example 000 or 0000." };
    case "atc":
      return { attrs: 'type="list"', formula1: atcRange, title: "ATC", message: "Choose an ATC from the list." };
    case "rate":
      return { attrs: 'type="decimal" operator="between"', formula1: "0", formula2: "99.99", title: "Tax rate", message: "Enter the rate in percent, from 0 to 99.99." };
    case "amount":
      return { attrs: 'type="decimal" operator="greaterThanOrEqual"', formula1: "0", title: column.heading, message: "Enter a number of zero or more." };
    case "text":
      return column.maxLength
        ? { attrs: 'type="textLength" operator="lessThanOrEqual"', formula1: String(column.maxLength), title: column.heading, message: `Use ${column.maxLength} characters or fewer.` }
        : null;
    default:
      return null;
  }
}

function dataValidationsXml(xlsx: Xlsx, columns: TemplateColumn[], atcRange: string): string {
  const items = columns.flatMap((column, index) => {
    const validation = columnValidation(column, atcRange);
    if (!validation) return [];
    const letter = xlsx.utils.encode_col(index);
    const formulas = (validation.formula1 ? `<formula1>${escapeXml(validation.formula1)}</formula1>` : "") +
      (validation.formula2 ? `<formula2>${escapeXml(validation.formula2)}</formula2>` : "");
    return [`<dataValidation ${validation.attrs} allowBlank="1" showErrorMessage="1" errorStyle="stop" ` +
      `errorTitle="${escapeXml(validation.title)}" error="${escapeXml(validation.message)}" ` +
      `sqref="${letter}2:${letter}${TEMPLATE_ROWS + 1}">${formulas}</dataValidation>`];
  });
  return items.length ? `<dataValidations count="${items.length}">${items.join("")}</dataValidations>` : "";
}

// Elements that follow <dataValidations> in CT_Worksheet (ECMA-376 §18.3.1.99).
const AFTER_VALIDATIONS = /<(?:hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;

function insertBeforeTrailing(xml: string, fragment: string): string {
  const match = AFTER_VALIDATIONS.exec(xml);
  const at = match ? match.index : xml.lastIndexOf("</worksheet>");
  return xml.slice(0, at) + fragment + xml.slice(at);
}

/** Adds a Text (@) cell format to styles.xml and returns its style index. */
function addTextStyle(stylesXml: string): { xml: string; index: number } {
  const match = /<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/.exec(stylesXml);
  if (!match) throw new Error("Template styles could not be prepared.");
  const index = Number(match[1]);
  const xml = stylesXml.replace(match[0],
    `<cellXfs count="${index + 1}">${match[2]}<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>`);
  return { xml, index };
}

function editEntry(xlsx: Xlsx, cfb: unknown, path: string, edit: (xml: string) => string): void {
  const entry = xlsx.CFB.find(cfb, path);
  if (!entry) throw new Error(`Template part ${path} is missing.`);
  const xml = new TextDecoder().decode(entry.content);
  entry.content = new TextEncoder().encode(edit(xml));
}

/** Builds the template workbook (.xlsx bytes) for one supported form. */
export function buildTemplate(xlsx: Xlsx, reportType: string): Uint8Array {
  const columns = templateColumns(reportType);
  const headings = columns.map(displayHeading);
  const widths = columns.map((column) => ({ wch: Math.max(12, displayHeading(column).length + 2) }));

  const data = xlsx.utils.aoa_to_sheet([headings]);
  data["!cols"] = widths;
  const example = xlsx.utils.aoa_to_sheet([headings, ...exampleRows(reportType)], { cellDates: true });
  example["!cols"] = widths;
  const instructions = xlsx.utils.aoa_to_sheet(instructionRows(reportType));
  instructions["!cols"] = [{ wch: 28 }, { wch: 10 }, { wch: 110 }];
  const atcCodes = [...VALID_ATC_CODES].sort();
  const lists = xlsx.utils.aoa_to_sheet([["ATC"], ...atcCodes.map((code) => [code])]);

  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, data, "Data");
  xlsx.utils.book_append_sheet(workbook, example, GUIDE_SHEETS[0]);
  xlsx.utils.book_append_sheet(workbook, instructions, GUIDE_SHEETS[1]);
  xlsx.utils.book_append_sheet(workbook, lists, GUIDE_SHEETS[2]);
  workbook.Workbook = { Sheets: [{}, {}, {}, { Hidden: 1 }] };

  const written = xlsx.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const cfb = xlsx.CFB.read(new Uint8Array(written), { type: "array" });

  let textStyle = 0;
  editEntry(xlsx, cfb, "/xl/styles.xml", (xml) => {
    const added = addTextStyle(xml);
    textStyle = added.index;
    return added.xml;
  });

  const atcRange = `Lists!$A$2:$A$${atcCodes.length + 1}`;
  editEntry(xlsx, cfb, "/xl/worksheets/sheet1.xml", (xml) => {
    let out = xml.replace('<sheetView workbookViewId="0"/>',
      '<sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView>');
    columns.forEach((column, index) => {
      if (column.kind !== "tin" && column.kind !== "branch") return;
      const col = `<col min="${index + 1}" max="${index + 1}" `;
      out = out.replace(col, `${col}style="${textStyle}" `);
    });
    return insertBeforeTrailing(out, dataValidationsXml(xlsx, columns, atcRange));
  });

  const zipped = xlsx.CFB.write(cfb, { type: "array", fileType: "zip" });
  return zipped instanceof Uint8Array ? zipped : new Uint8Array(zipped as ArrayLike<number>);
}
