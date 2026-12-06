import * as DatConverter from "./converter.ts";
import type { BuildDatResult } from "./types.ts";
import { formatCents, lastDay, pad, text, toCents } from "./sap-common.ts";
import { documentKey, documentLabel } from "./sap-withholding.ts";

/*
 * SAP Business One pull -> BIR Sales Journal (SJ) / Purchase Journal (PJ).
 * This part holds the pull plan and the mapping profiles; the source builder
 * and DAT reconciliation are added to this module in later tasks.
 */

type JournalReportType = "SJ" | "PJ";
type VatBucket = "vatable" | "exempt" | "zero-rated";

type JournalMappingProfile = {
  id: string;
  reportType: JournalReportType;
  status: string;
  reason: string;
  companyDB: string;
  taxCodes: Record<string, VatBucket>;
  branches: Record<string, string> | "single-branch";
};

type JournalPullPlanOk = {
  errors: [];
  reportType: JournalReportType;
  period: string;
  direction: string;
  sources: string[];
  from: string;
  to: string;
  branch: number | null;
};

const JOURNAL_PULL_REPORTS: Record<JournalReportType, { direction: "sales" | "purchase"; sources: string[] }> = {
  SJ: { direction: "sales", sources: ["sales-invoices"] },
  PJ: { direction: "purchase", sources: ["purchase-invoices"] }
};

const PROFILE_REASON =
  "Confirm the client's approved VAT group list (vatable / exempt / zero-rated), the SAP branch → BIR branch code map, the gross/discount/net derivation (gross = vatable + exempt + zero-rated + VAT; net = gross − discount), the PJ reference (supplier invoice no. NumAtCard), the treatment of cancelled invoices and of down payments, and that local currency is PHP.";

// Pending approval until an approved mapping document fills in the lists (AGENTS.md section 4).
const JOURNAL_MAPPING_PROFILES: JournalMappingProfile[] = [
  { id: "SAPB1-JRNL-to-SJ", reportType: "SJ", status: "pending-approval", reason: PROFILE_REASON, companyDB: "", taxCodes: {}, branches: {} },
  { id: "SAPB1-JRNL-to-PJ", reportType: "PJ", status: "pending-approval", reason: PROFILE_REASON, companyDB: "", taxCodes: {}, branches: {} }
];

function isJournalReport(reportType: string | undefined): reportType is JournalReportType {
  return reportType === "SJ" || reportType === "PJ";
}

// undefined/null -> all branches (null); a positive integer or numeric string -> that branch; else invalid.
function parseBranch(value: unknown): { branch: number | null } | { error: string } {
  if (value === undefined || value === null) return { branch: null };
  const number = typeof value === "number" ? value : typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN;
  if (Number.isInteger(number) && number > 0) return { branch: number };
  return { error: "Choose a valid SAP branch." };
}

/** Date range and SAP sources for one calendar month of a journal report. */
function journalPullPlan(reportType: string | undefined, period: unknown, sapBranch?: unknown): { errors: string[] } | JournalPullPlanOk {
  if (!isJournalReport(reportType)) {
    return {
      errors: [`SAP pulls are not available for ${reportType || "this report"}. Supported: ${Object.keys(JOURNAL_PULL_REPORTS).join(", ")}.`]
    };
  }
  const match = /^(\d{4})-(\d{2})$/.exec(String(period ?? ""));
  const year = match ? Number(match[1]) : NaN;
  const month = match ? Number(match[2]) : NaN;
  if (!match || month < 1 || month > 12) {
    return { errors: ["Choose a valid reporting month (YYYY-MM)."] };
  }
  const parsed = parseBranch(sapBranch);
  if ("error" in parsed) return { errors: [parsed.error] };

  const report = JOURNAL_PULL_REPORTS[reportType];
  return {
    errors: [],
    reportType,
    period: match[0],
    direction: report.direction,
    sources: [...report.sources],
    from: `${year}-${pad(month)}-01`,
    to: `${year}-${pad(month)}-${pad(lastDay(year, month))}`,
    branch: parsed.branch
  };
}

// ---- SAP payload shapes (external data: leaf fields stay unknown) ------------

type JournalLine = { LineNum?: unknown; VatGroup?: unknown; LineTotal?: unknown; TaxTotal?: unknown };
type JournalFreight = { ExpenseCode?: unknown; VatGroup?: unknown; LineTotal?: unknown; TaxSum?: unknown };
type JournalDocumentBody = {
  DocNum?: unknown;
  DocDate?: unknown;
  CardCode?: unknown;
  CardName?: unknown;
  FederalTaxID?: unknown;
  NumAtCard?: unknown;
  Address?: unknown;
  Comments?: unknown;
  BPL_IDAssignedToInvoice?: unknown;
  DocCurrency?: unknown;
  Cancelled?: unknown;
  CancelStatus?: unknown;
  DocTotal?: unknown;
  VatSum?: unknown;
  TotalDiscount?: unknown;
  WTAmount?: unknown;
  RoundingDiffAmount?: unknown;
  DownPaymentAmount?: unknown;
  DownPaymentAmountVat?: unknown;
  DocumentLines?: JournalLine[];
  DocumentAdditionalExpenses?: JournalFreight[];
};
type JournalItem = {
  sourceIdentity?: { objectType?: string; docEntry?: unknown; docNum?: unknown };
  sourceHash?: string;
  document?: JournalDocumentBody;
};
type JournalListing = { source: string; from?: string; to?: string; documents?: JournalItem[] };
type JournalTaxCode = { Code?: unknown; Name?: unknown };

type JournalPull = {
  kind: "journal";
  reportType?: string;
  period?: unknown;
  branch?: number | null;
  connection?: { name: string; companyDB: string };
  listings: JournalListing[];
  taxCodes?: JournalTaxCode[];
};

type JournalDocumentSummary = {
  key: string;
  label: string;
  source: string;
  objectType: string;
  docEntry: unknown;
  docNum: unknown;
  docDate: string;
  cardCode: string;
  cardName: string;
  tin: string;
  net: string;
  sourceHash: string;
  included: boolean;
  issues: string[];
};

type JournalTotals = { gross: string; taxBase: string; vatExempt: string; vatZero: string; discount: string; vat: string; net: string };
type JournalReconciliation = {
  includedDocuments: number;
  excludedDocuments: number;
  detailRows: number;
  totals: JournalTotals;
  /** Set right after the object is built. */
  matches?: boolean;
};

type JournalSource = {
  headers: string[];
  rows: string[][];
  rowNumbers: number[];
  metadata: Record<string, never>;
  errors: string[];
  warnings: string[];
  notes: string[];
  profile: JournalMappingProfile | null;
  documents: JournalDocumentSummary[];
  branchCode: string | null;
  reconciliation: JournalReconciliation | null;
};

const MAX_ISSUES_PER_DOCUMENT = 10;

function findJournalProfile(reportType: string | undefined, profiles: JournalMappingProfile[]): JournalMappingProfile | null {
  return profiles.find((profile) => profile.reportType === reportType) || null;
}

function journalHeaders(reportType: JournalReportType): string[] {
  const party = reportType === "SJ" ? "Customer" : "Vendor";
  return [
    "Date",
    `${party} TIN`,
    `${party} Name`,
    `${party} Address`,
    "Description",
    "Reference No.",
    "Gross Amount",
    "Vatable Amount",
    "VAT Exempt Amount",
    "Zero Rated Amount",
    "Discount Amount",
    "VAT Amount",
    "Net Amount"
  ];
}

/*
 * Converts a SAP journal pull (AR/AP invoices of one month and branch) into a
 * canonical buildDat source: one invoice -> one SJ/PJ row. The VAT bucket comes
 * only from the profile's approved tax-code list and the BIR branch code only
 * from its approved branch map; anything else blocks (AGENTS.md section 4).
 */
function toSource(
  pull: JournalPull | null | undefined,
  { reportType, excluded = [], profiles = JOURNAL_MAPPING_PROFILES }: { reportType?: string; excluded?: Iterable<string>; profiles?: JournalMappingProfile[] } = {}
): JournalSource {
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const excludedKeys = new Set(excluded);
  const documents: JournalDocumentSummary[] = [];
  const result = (extra: Partial<JournalSource> = {}): JournalSource => ({
    headers: [],
    rows: [],
    rowNumbers: [],
    metadata: {},
    errors,
    warnings,
    notes,
    profile: null,
    documents,
    branchCode: null,
    reconciliation: null,
    ...extra
  });

  if (!pull || typeof pull !== "object" || pull.kind !== "journal" || !Array.isArray(pull.listings)) {
    errors.push("The SAP pull result is missing or incomplete. Pull the documents again.");
    return result();
  }
  if (pull.reportType !== reportType) {
    errors.push(`These SAP documents were pulled for ${pull.reportType}, but the selected report is ${reportType}. Pull again for the selected report.`);
    return result();
  }
  const plan = journalPullPlan(reportType, pull.period, pull.branch);
  if (plan.errors.length || !("from" in plan)) {
    errors.push(...plan.errors);
    return result();
  }

  const expectedSources = new Set(plan.sources);
  const pulledSources = new Set(pull.listings.map((listing) => listing.source));
  for (const sourceKey of expectedSources) {
    if (!pulledSources.has(sourceKey)) errors.push(`The SAP pull did not include ${sourceKey}; the result is incomplete. Pull the documents again.`);
  }
  for (const listing of pull.listings) {
    if (!expectedSources.has(listing.source)) {
      errors.push(`The SAP pull included unexpected source ${listing.source} for ${reportType}.`);
    } else if (listing.from !== plan.from || listing.to !== plan.to) {
      errors.push(`The ${listing.source} listing covers ${listing.from}..${listing.to}, not the required ${plan.from}..${plan.to}.`);
    }
  }

  const profile = findJournalProfile(reportType, profiles);
  if (!profile) {
    errors.push(`No SAP mapping profile exists for ${reportType}.`);
    return result();
  }
  const approvedProfile = profile.status === "approved";
  if (!approvedProfile) {
    errors.push(`The SAP Business One → ${reportType} field mapping (${profile.id}) is pending approval, so conversion is disabled. ${profile.reason}`);
  } else if (pull.connection?.companyDB !== profile.companyDB) {
    errors.push(
      `The mapping ${profile.id} was approved for company database ${profile.companyDB || "(none)"}, but the SAP documents come from ${pull.connection?.companyDB || "(unknown)"}. Another company's tax-code list is never reused.`
    );
    return result({ profile });
  }

  // Branch: one DAT holds one SAP branch; the BIR code comes from the approved map.
  let branchCode: string | null = null;
  if (profile.branches === "single-branch") {
    if (plan.branch !== null) errors.push(`${profile.id} is for a company without SAP branches, but branch ${plan.branch} was pulled.`);
  } else if (plan.branch === null) {
    errors.push(`${profile.id} requires a SAP branch, but none was chosen. Pull again with a branch.`);
  } else {
    const mapped = profile.branches[String(plan.branch)];
    if (!mapped) errors.push(`SAP branch ${plan.branch} is not in the approved branch map of ${profile.id}.`);
    else branchCode = mapped;
  }

  const codeNames = new Map<string, string>();
  for (const code of Array.isArray(pull.taxCodes) ? pull.taxCodes : []) {
    const key = text(code?.Code);
    if (key) codeNames.set(key, text(code?.Name));
  }
  const codeText = (code: string): string => {
    const name = codeNames.get(code);
    return name ? `${code} (${name})` : code;
  };

  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  const sums = { gross: 0, taxBase: 0, vatExempt: 0, vatZero: 0, discount: 0, vat: 0, net: 0 };
  let includedDocuments = 0;
  let firstCurrency = "";

  for (const listing of pull.listings) {
    if (!expectedSources.has(listing.source)) continue;
    for (const item of Array.isArray(listing.documents) ? listing.documents : []) {
      const doc: JournalDocumentBody = item?.document || {};
      const key = documentKey(item);
      const label = documentLabel(item);
      const included = !excludedKeys.has(key);
      const issues: string[] = [];
      const issue = (message: string) => {
        if (issues.length < MAX_ISSUES_PER_DOCUMENT) issues.push(message);
      };

      const docDate = text(doc.DocDate).slice(0, 10);
      const name = text(doc.CardName);
      const tinParts = DatConverter.splitTinBranch(text(doc.FederalTaxID));

      if ((text(doc.Cancelled) && text(doc.Cancelled) !== "tNO") || text(doc.CancelStatus) === "csCancellation") {
        issue(`is cancelled or a cancellation document (Cancelled=${text(doc.Cancelled)}, CancelStatus=${text(doc.CancelStatus)}). Exclude it, or confirm how cancellations are reported.`);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(docDate) || docDate < plan.from || docDate > plan.to) {
        issue(`has document date ${docDate || "(blank)"}, outside ${plan.from}..${plan.to}.`);
      }
      if (!tinParts) issue("has no valid TIN (FederalTaxID must be XXX-XXX-XXX or XXX-XXX-XXX-BBBB). The TIN is never assumed.");
      if (!name) issue("has a blank business partner name (CardName).");

      const docBranch = text(doc.BPL_IDAssignedToInvoice);
      if (profile.branches === "single-branch") {
        if (docBranch) issue(`belongs to SAP branch ${docBranch}, but ${profile.id} is for a company without branches.`);
      } else if (plan.branch !== null && docBranch !== String(plan.branch)) {
        issue(`belongs to SAP branch ${docBranch || "(none)"}, not the pulled branch ${plan.branch}.`);
      }

      const buckets = { vatable: 0, exempt: 0, "zero-rated": 0 };
      let lineSum = 0;
      let taxSum = 0;
      let taxKnown = true;
      const classify = (at: string, vatGroup: unknown, lineTotal: unknown, tax: unknown) => {
        const group = text(vatGroup);
        const amount = toCents(lineTotal);
        const bucket = group ? profile.taxCodes[group] : undefined;
        if (!group) issue(`${at} has no VatGroup.`);
        else if (!bucket) issue(`${at}: VAT group ${codeText(group)} is not in the approved tax-code list of ${profile.id}.`);
        if (amount === null) issue(`${at} has no LineTotal.`);
        else {
          lineSum += amount;
          if (bucket) buckets[bucket] += amount;
        }
        const taxCents = toCents(tax);
        if (taxCents === null) taxKnown = false;
        else taxSum += taxCents;
      };
      (Array.isArray(doc.DocumentLines) ? doc.DocumentLines : []).forEach((line, index) =>
        classify(`line ${line?.LineNum ?? index}`, line?.VatGroup, line?.LineTotal, line?.TaxTotal)
      );
      (Array.isArray(doc.DocumentAdditionalExpenses) ? doc.DocumentAdditionalExpenses : []).forEach((line, index) =>
        classify(`freight line ${line?.ExpenseCode ?? index}`, line?.VatGroup, line?.LineTotal, line?.TaxSum)
      );

      const vat = toCents(doc.VatSum);
      const docTotal = toCents(doc.DocTotal);
      const discount = toCents(doc.TotalDiscount) ?? 0;
      const rounding = toCents(doc.RoundingDiffAmount) ?? 0;
      const downPayment = toCents(doc.DownPaymentAmount) ?? 0;
      const downPaymentVat = toCents(doc.DownPaymentAmountVat) ?? 0;
      const withholding = toCents(doc.WTAmount) ?? 0;
      if (vat === null) issue("has no VatSum.");
      if (docTotal === null) issue("has no DocTotal.");
      if (downPayment !== 0 || downPaymentVat !== 0) {
        issue("has a drawn down payment; down payment treatment is not confirmed.");
      }
      if (vat !== null && docTotal !== null) {
        const expected = lineSum - discount + vat + rounding - downPayment - downPaymentVat;
        // Withholding is not part of the SJ/PJ amounts. SAP deducts WTAmount from DocTotal on
        // purchase invoices and on some sales invoices, but not on others (seen on a real database),
        // so either total reconciles; any other difference still blocks.
        if (Math.abs(expected - docTotal) > 1 && Math.abs(expected - (docTotal + withholding)) > 1) {
          issue(
            `does not reconcile: lines ${formatCents(lineSum)} − discount ${formatCents(discount)} + VAT ${formatCents(vat)} + rounding ${formatCents(rounding)} gives ${formatCents(expected)}, but DocTotal is ${formatCents(docTotal)}${withholding ? ` (${formatCents(docTotal + withholding)} with WTAmount added back)` : ""}. The SJ/PJ derivation does not describe this document.`
          );
        }
        if (taxKnown && taxSum !== vat) {
          warnings.push(`${label}: line VAT total ${formatCents(taxSum)} differs from VatSum ${formatCents(vat)}. The SAP VatSum is kept.`);
        }
      }

      const currency = text(doc.DocCurrency);
      if (!firstCurrency) firstCurrency = currency;
      else if (currency !== firstCurrency) notes.push(`${label} is in ${currency || "(no currency)"}, not ${firstCurrency}; SAP local-currency amounts are used.`);

      const taxBase = buckets.vatable;
      const vatExempt = buckets.exempt;
      const vatZero = buckets["zero-rated"];
      const gross = vat === null ? null : taxBase + vatExempt + vatZero + vat;
      const net = gross === null ? null : gross - discount;

      documents.push({
        key,
        label,
        source: listing.source,
        objectType: item?.sourceIdentity?.objectType || "",
        docEntry: item?.sourceIdentity?.docEntry ?? null,
        docNum: item?.sourceIdentity?.docNum ?? doc.DocNum ?? null,
        docDate,
        cardCode: text(doc.CardCode),
        cardName: name,
        tin: text(doc.FederalTaxID),
        net: net === null ? "" : formatCents(net),
        sourceHash: item?.sourceHash || "",
        included,
        issues
      });

      if (!included) continue;
      // A null tinParts/gross/net/vat always raised an issue above; the checks narrow the types.
      if (issues.length || !tinParts || gross === null || net === null || vat === null) {
        for (const message of issues) errors.push(`${label} ${message}`);
        continue;
      }

      const docNum = text(item?.sourceIdentity?.docNum ?? doc.DocNum);
      const reference = reportType === "PJ" ? text(doc.NumAtCard) || docNum : docNum;
      includedDocuments += 1;
      rows.push([
        `${docDate.slice(5, 7)}/${docDate.slice(8, 10)}/${docDate.slice(0, 4)}`,
        tinParts.tin,
        name,
        text(doc.Address),
        text(doc.Comments),
        reference,
        formatCents(gross),
        formatCents(taxBase),
        formatCents(vatExempt),
        formatCents(vatZero),
        formatCents(discount),
        formatCents(vat),
        formatCents(net)
      ]);
      rowNumbers.push(rows.length);
      sums.gross += gross;
      sums.taxBase += taxBase;
      sums.vatExempt += vatExempt;
      sums.vatZero += vatZero;
      sums.discount += discount;
      sums.vat += vat;
      sums.net += net;
    }
  }

  if (!documents.length) {
    errors.push(`SAP returned no invoices for ${plan.from}..${plan.to}.`);
  } else if (!includedDocuments && !errors.length) {
    errors.push("Every SAP document was excluded. Include at least one document.");
  }

  const reconciliation: JournalReconciliation = {
    includedDocuments,
    excludedDocuments: documents.filter((item) => !item.included).length,
    detailRows: rows.length,
    totals: {
      gross: formatCents(sums.gross),
      taxBase: formatCents(sums.taxBase),
      vatExempt: formatCents(sums.vatExempt),
      vatZero: formatCents(sums.vatZero),
      discount: formatCents(sums.discount),
      vat: formatCents(sums.vat),
      net: formatCents(sums.net)
    }
  };
  reconciliation.matches = !errors.length && reconciliation.detailRows === reconciliation.includedDocuments;
  if (!errors.length && !reconciliation.matches) {
    errors.push(`Internal reconciliation failed: ${reconciliation.includedDocuments} invoices but ${reconciliation.detailRows} detail rows.`);
  }

  notes.push("One DAT row is written per invoice. Credit memos are not part of SJ/PJ (they belong to CMJ/DMJ).");
  notes.push("Amounts are SAP local-currency values. Confirm that the company's local currency is PHP.");

  return result({ headers: journalHeaders(plan.reportType), rows, rowNumbers, profile, branchCode, reconciliation });
}

/**
 * Source-to-DAT reconciliation for a journal pull: one detail record per
 * included invoice, the same seven control totals, and the DAT agent branch
 * equal to the mapped BIR branch code.
 * @returns discrepancies (empty when reconciled)
 */
function reconcileDat(
  adapted: Pick<JournalSource, "rows" | "reconciliation" | "branchCode"> | null | undefined,
  datResult: Pick<BuildDatResult, "errors" | "detailCount" | "totalGross" | "totalTaxBase" | "totalVatExempt" | "totalVatZero" | "totalDiscount" | "totalVat" | "totalNet"> | null | undefined,
  agentBranch: string
): string[] {
  const expected = adapted?.reconciliation;
  // !adapted only narrows the type: expected is set only when adapted is.
  if (!expected || !adapted || !datResult || datResult.errors?.length) {
    return ["The DAT output could not be reconciled with the SAP documents."];
  }
  const problems: string[] = [];
  if (datResult.detailCount !== expected.includedDocuments) {
    problems.push(`The DAT has ${datResult.detailCount} detail records, but ${expected.includedDocuments} invoices were included.`);
  }
  const checks: [string, string | undefined, string][] = [
    ["gross amount", datResult.totalGross, expected.totals.gross],
    ["vatable amount", datResult.totalTaxBase, expected.totals.taxBase],
    ["VAT-exempt amount", datResult.totalVatExempt, expected.totals.vatExempt],
    ["zero-rated amount", datResult.totalVatZero, expected.totals.vatZero],
    ["discount", datResult.totalDiscount, expected.totals.discount],
    ["VAT", datResult.totalVat, expected.totals.vat],
    ["net amount", datResult.totalNet, expected.totals.net]
  ];
  for (const [label, actual, wanted] of checks) {
    if (actual !== wanted) problems.push(`DAT total ${label} ${actual} does not match the SAP invoices (${wanted}).`);
  }
  if (adapted.branchCode !== null && agentBranch !== adapted.branchCode) {
    problems.push(`The branch code ${agentBranch} entered for the DAT does not match the approved BIR branch code ${adapted.branchCode} of the pulled SAP branch.`);
  }
  return problems;
}

export { JOURNAL_MAPPING_PROFILES, JOURNAL_PULL_REPORTS, isJournalReport, journalPullPlan, reconcileDat, toSource };
export type {
  JournalDocumentSummary,
  JournalListing,
  JournalMappingProfile,
  JournalPull,
  JournalPullPlanOk,
  JournalReconciliation,
  JournalSource,
  JournalTaxCode,
  JournalTotals,
  VatBucket
};
