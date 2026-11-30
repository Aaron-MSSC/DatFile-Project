import test from "node:test";
import assert from "node:assert/strict";
import { buildDat, getColumnSuggestions, getMissingColumns } from "../shared/converter.ts";
import type { AgentInfo, Cell } from "../shared/types.ts";

// Agent, Excel and DAT values transcribed from the "Sample Excel File" and
// "Sample DAT File" images of the Sales and Purchase Transaction layouts in
// Documentation/Documentation.pdf (pages 9-10). They are the documentation's
// sample values, not taxpayer data.
const AGENT = {
  tin: "123456789", branch: "0000", rdo: "143", name: "MSSC",
  tradeName: "TRADER",
  address1: "LOT 5 BLK 8 PRK 7 STA TERESA STREET BRGY",
  address2: "LUCENA CITY MANDALUYONG 46000"
};

const SALES_HEADERS = ["client_TIN", "companyName", "lastName", "firstName", "middleName", "address1", "address2", "exempt", "zeroRated", "taxableNetofVat", "vatRate", "outputVat", "totalSales", "grossTaxable"];
const SALES_ROWS: Cell[][] = [
  ["000122222", "", "KATINDIG", "ANDRES", "BONIFACIO", "", "", 0, 0, 107142.86, 12, 12857.14, 107142.86, 120000],
  ["321112233", "", "KATIÑ\\DIG", "ANDRES", "BONIFACIO", "", "", 25100, 200, 365000, 12, 43800, 390300, 408800],
  ["421112244", "", "KATINDIG", "ANDRES", "BONIFACIO", "", "", 2000, 0, 55357.14, 12, 6642.86, 57357.14, 62000]
];

const PURCHASE_HEADERS = ["Vendor_TIN", "companyName", "lastName", "firstName", "middleName", "address1", "address2", "exempt", "zeroRated", "services", "capitalGoods", "otherThancapitalGoods", "taxableNetofVat", "vatRate", "inputVat", "totalPurchases"];
const PURCHASE_ROWS: Cell[][] = [
  ["000345678", "", "KATINDIG", "ROBIN", "PADILLA", "ADDRESS1", "ADDRESS2", 0, 2000, 8928.57, 0, 0, 8928.57, 12, 1071.43, 10928.57],
  ["212345678", "ONE CORPORATION", "", "", "", "ADDRESS1", "ADDRESS2", 0, 0, 75000, -20000, 5000, 60000, 12, 7200, 60000]
];

const build = (reportType: string, headers: string[], rows: Cell[][], agent: AgentInfo = AGENT) =>
  buildDat({ headers, rows, rowNumbers: rows.map((_, i) => i + 2), reportType, period: "2024-01", agent });

test("SLP reproduces the documentation's sample Purchases DAT file", () => {
  const result = build("SLP", PURCHASE_HEADERS, PURCHASE_ROWS);
  assert.deepEqual(result.errors, []);
  assert.equal(result.filename, "123456789P012024.DAT");
  assert.equal(result.text, [
    'H,P,"123456789","MSSC","","","","TRADER","LOT 5 BLK 8 PRK 7 STA TERESA STREET BRGY","LUCENA CITY MANDALUYONG 46000",0.00,2000.00,83928.57,-20000.00,5000.00,8271.43,8271.43,0.00,143,01/31/2024,12',
    'D,P,"000345678",,"KATINDIG","ROBIN","PADILLA","ADDRESS1","ADDRESS2",0.00,2000.00,8928.57,0.00,0.00,1071.43,123456789,01/31/2024',
    'D,P,"212345678","ONE CORPORATION",,,,"ADDRESS1","ADDRESS2",0.00,0.00,75000.00,-20000.00,5000.00,7200.00,123456789,01/31/2024'
  ].join("\r\n"));
  assert.equal(result.detailCount, 2);
});

test("SLS reproduces the sample Sales detail lines and header layout", () => {
  const result = build("SLS", SALES_HEADERS, SALES_ROWS);
  assert.deepEqual(result.errors, []);
  assert.equal(result.filename, "123456789S012024.DAT");
  const [header, ...details] = result.text.split("\r\n");
  // The sample has a fourth, redacted detail line, so its header totals cannot be compared;
  // these are the totals of the three visible lines.
  assert.equal(header, 'H,S,"123456789","MSSC","","","","TRADER","LOT 5 BLK 8 PRK 7 STA TERESA STREET BRGY","LUCENA CITY MANDALUYONG 46000",27100.00,200.00,527500.00,63300.00,143,01/31/2024,12');
  assert.deepEqual(details, [
    'D,S,"000122222",,"KATINDIG","ANDRES","BONIFACIO",,,0.00,0.00,107142.86,12857.14,123456789,01/31/2024',
    'D,S,"321112233",,"KATINDIG","ANDRES","BONIFACIO",,,25100.00,200.00,365000.00,43800.00,123456789,01/31/2024',
    'D,S,"421112244",,"KATINDIG","ANDRES","BONIFACIO",,,2000.00,0.00,55357.14,6642.86,123456789,01/31/2024'
  ]);
  assert.match(result.summary!, /^3 detail records · Total exempt 27100\.00 · Total zero rated 200\.00 · Total taxable net of vat 527500\.00 · Total output vat 63300\.00$/);
});

test("SLSP return date is the last day of the selected month", () => {
  const result = buildDat({ headers: SALES_HEADERS, rows: SALES_ROWS.slice(0, 1), rowNumbers: [2], reportType: "SLS", period: "2024-02", agent: AGENT });
  assert.match(result.text, /,02\/29\/2024,12\r\n/);
  assert.match(result.text, /,123456789,02\/29\/2024$/);
});

test("SLSP header quotes empty optional agent fields", () => {
  const { tradeName, address1, address2, ...plain } = AGENT;
  const result = build("SLS", SALES_HEADERS, SALES_ROWS.slice(0, 1), plain);
  assert.match(result.text, /^H,S,"123456789","MSSC","","","","","","",0\.00,/);
});

test("SLSP checks totals, names, rates and required columns", () => {
  const rows = SALES_ROWS.map((row) => [...row]);
  rows[0]![12] = 100;                      // totalSales wrong
  rows[1]![2] = ""; rows[1]![3] = "";      // no name at all
  rows[2]![10] = 0;                        // taxable row without a VAT rate
  const result = build("SLS", SALES_HEADERS, rows);
  const text = result.errors.join("\n");
  assert.match(text, /Row 2: Total Sales \(100\.00\) does not equal Exempt \+ Zero Rated \+ Taxable Net of VAT \(107142\.86\)\./);
  assert.match(text, /Row 3: Enter the Company Name, or the Last Name and First Name of an individual\./);
  assert.match(text, /Row 4: VAT Rate is required when the row has a taxable amount or VAT\./);

  const mixed = SALES_ROWS.map((row) => [...row]);
  mixed[1]![10] = 10;
  assert.match(build("SLS", SALES_HEADERS, mixed).errors.join("\n"), /All rows must use the same VAT Rate; found 12\.00, 10\.00/);

  const purchases = PURCHASE_ROWS.map((row) => [...row]);
  purchases[1]![12] = 70000;
  assert.match(build("SLP", PURCHASE_HEADERS, purchases).errors.join("\n"),
    /Row 3: Taxable Net of VAT \(70000\.00\) does not equal Services \+ Capital Goods \+ Other than Capital Goods \(60000\.00\)\./);

  const noRate = SALES_HEADERS.filter((h) => h !== "vatRate");
  assert.deepEqual(getMissingColumns(noRate, "SLS"), ["VAT Rate"]);
  assert.deepEqual(build("SLS", noRate, SALES_ROWS.map((row) => row.filter((_, i) => i !== 10))).errors, ["Missing required Excel columns: VAT Rate."]);
});

test("SLSP optional total columns may be left out", () => {
  const headers = SALES_HEADERS.slice(0, 12);
  const result = build("SLS", headers, SALES_ROWS.map((row) => row.slice(0, 12)));
  assert.deepEqual(result.errors, []);
});

test("SLSP column suggestions use the SLSP headings", () => {
  const headers = [...SALES_HEADERS];
  headers[0] = "client_TlN";
  const suggestions = getColumnSuggestions(headers, "SLS");
  assert.deepEqual(suggestions.map((item) => item.field), ["tin"]);
});

test("an oversized negative amount is rejected like an oversized positive one", () => {
  const rows = PURCHASE_ROWS.map((row) => [...row]);
  rows[1]![10] = -100000000000;
  rows[1]![12] = "";
  rows[1]![15] = "";
  assert.match(build("SLP", PURCHASE_HEADERS, rows).errors.join("\n"), /Row 3: Capital Goods exceeds the documented 11-digit amount limit/);
  assert.deepEqual(build("SLP", PURCHASE_HEADERS, PURCHASE_ROWS).errors, [], "ordinary negative adjustments still pass");
});
