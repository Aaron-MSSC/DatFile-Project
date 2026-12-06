/** Withholding agent. buildDat also reads the optional name parts for SAWT headers. */
export type AgentInfo = {
  tin: string;
  branch: string;
  rdo: string;
  name: string;
  lastName?: string;
  firstName?: string;
  middleName?: string;
  /** SLSP header only: trade name and the two address lines (optional). */
  tradeName?: string;
  address1?: string;
  address2?: string;
};

export type Cell = string | number | boolean | Date | null | undefined;

export type BuildDatInput = {
  headers: string[];
  rows: Cell[][];
  rowNumbers?: number[];
  reportType: string;
  period: string;
  agent: AgentInfo;
};

/**
 * Result of buildDat (shared/converter.ts). Failure results carry errors and
 * empty filename/text; success results have errors: [] plus the optional fields.
 * Ledger report types add the per-column totals; alphalist/SAWT types add
 * totalIncome/totalWithheld/reportTitle.
 */
export type BuildDatResult = {
  errors: string[];
  filename: string;
  text: string;
  detailCount?: number;
  columns?: Record<string, number>;
  missingColumns?: string[];
  summary?: string;
  reportTitle?: string;
  totalIncome?: string;
  totalWithheld?: string;
  totalDebit?: string;
  totalCredit?: string;
  totalAmount?: string;
  totalGross?: string;
  totalTaxBase?: string;
  totalVatExempt?: string;
  totalVatZero?: string;
  totalDiscount?: string;
  totalVat?: string;
  totalWithholding?: string;
  totalNet?: string;
  /** Cautions to show with the generated file, e.g. an unverified DAT layout. */
  notices?: string[];
};

/** Shape of an entry in the REPORTS table (alphalist/form report types). */
export type ReportDefinition = {
  title: string;
  headerType: string;
  headerCode: string;
  detailType: string;
  detailCode: string;
  controlType: string;
  controlCode: string;
  schedule: string | null;
  isSawt?: boolean;
  /** false while the layout awaits verification against a BIR reference DAT. */
  layoutVerified?: boolean;
};
