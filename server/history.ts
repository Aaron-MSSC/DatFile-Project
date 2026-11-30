// DAT conversion history (Milestones Phase 8).
//
// One record per conversion attempt. Records are append-only and hash-chained
// (same scheme as the planned audit chain in 1.1 / SA-13), so editing or
// removing a stored record is detected by verifyChain(). The store never holds
// payee TINs, names, addresses or source-row values, and it does not store the
// withholding agent's TIN, branch or the DAT filename (decision pending, 8.3):
// regenerations are linked through a keyed HMAC of agent TIN + branch + form +
// period, which cannot be reversed without the server-side key.

import fs from "node:fs/promises";
import path from "node:path";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

const REPORT_TYPES = new Set([
  "1600VT", "1601EQ", "1601FQ", "0619F", "2306", "2550M", "2550Q", "SLS", "SLP",
  "AT", "CRB", "DJ", "CMJ", "DMJ", "GJ", "GL", "IJ", "PJ", "SJ"
]);
const SOURCE_MODES = new Set(["data-only", "bir-report", "sql-json", "sap-pull"]);
const OUTCOMES = new Set(["SUCCESS", "FAILED", "BLOCKED"]);
// Reason categories only, never free text.
const REASONS: Record<string, Set<string>> = {
  FAILED: new Set(["CONVERSION_ERROR"]),
  BLOCKED: new Set(["PREFLIGHT_VALIDATION", "SOURCE_BLOCKED", "RECONCILIATION_MISMATCH"])
};
const LINE_ENDINGS = new Set(["CRLF", "LF", "MIXED", "NONE"]);
const SHA256 = /^[0-9a-f]{64}$/;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIN = /^\d{9}$/;
const BRANCH = /^\d{3,5}$/;

// Fixed key order for hashing. Changing it invalidates every stored hash.
const HASHED_KEYS: readonly string[] = [
  "id", "sequence", "timestamp", "userId", "userEmail", "userRole",
  "sourceMode", "reportType", "period", "outcome", "reasonCategory",
  "recordCounts", "controlTotals", "reconciliation", "datFile", "source",
  "docControlNo", "subjectKey", "supersedes", "prevHash"
];

type CountSummary = { totalRows: number; validRecords: number; errorCount: number };

type ReconciliationSummary = {
  sourceRecords: number;
  datDetailRecords: number;
  recordsMatch: boolean | null;
  grandTotalMatches: boolean | null;
  sapDocumentsMatch: boolean | null;
};

type DatFileInfo = { sha256: string; bytes: number; recordCount: number; lineEndings: string };

type SourceInfo =
  | {
      kind: "SAP_PULL";
      connectionName: string | null;
      dateRange: { from: string; to: string } | null;
      docEntryListSha256: string | null;
      documentCount: number;
    }
  | { kind: "SQL_JSON"; payloadSha256: string | null }
  | { kind: "EXCEL"; workbookSha256: string | null; worksheetName: string | null };

type HistoryRecord = {
  id: string;
  sequence: number;
  timestamp: string;
  userId: string;
  userEmail: string | null;
  userRole: string | null;
  sourceMode: string;
  reportType: string;
  period: string;
  outcome: string;
  reasonCategory: string | null;
  recordCounts: CountSummary;
  controlTotals: Record<string, number> | null;
  reconciliation: ReconciliationSummary | null;
  datFile: DatFileInfo | null;
  source: SourceInfo;
  docControlNo: string | null;
  subjectKey: string | null;
  supersedes: string | null;
  prevHash: string | null;
  hash: string;
};

type HistoryDraft = Omit<HistoryRecord, "hash">;

type PresentedRecord = Omit<HistoryRecord, "subjectKey"> & { supersededBy: string | null };

type HistorySubject = { agentTin: string; agentBranch: string };

type SanitizedInput = {
  sourceMode: string;
  reportType: string;
  period: string;
  outcome: string;
  reasonCategory: string | null;
  recordCounts: CountSummary;
  controlTotals: Record<string, number> | null;
  reconciliation: ReconciliationSummary | null;
  datFile: DatFileInfo | null;
  source: SourceInfo;
  subject: HistorySubject | null;
};

type HistoryUser = { id: string; email?: unknown; role?: unknown };

type HistoryStoreOptions = { keyFilePath?: string; now?: () => Date };

type AuditLike = { action?: unknown; details?: string | null; timestamp: string };

// Raw request body: every field is validated against the allow-lists below
// before use, so values are deliberately left untyped at this boundary.
type RawBody = Record<string, any>;

class HistoryError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

class ConversionHistoryStore {
  filePath: string;
  keyFilePath: string;
  now: () => Date;
  records: HistoryRecord[];
  key: Buffer | null;
  writeQueue: Promise<unknown>;

  constructor(filePath: string, { keyFilePath = `${filePath}.key`, now = () => new Date() }: HistoryStoreOptions = {}) {
    this.filePath = filePath;
    this.keyFilePath = keyFilePath;
    this.now = now;
    this.records = []; // oldest first
    this.key = null;
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    this.key = await loadOrCreateKey(this.keyFilePath);

    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let records: unknown;
    try {
      records = JSON.parse(contents);
    } catch {
      throw new Error(`The conversion history file is not valid JSON: ${this.filePath}`);
    }
    if (!Array.isArray(records)) {
      throw new Error(`The conversion history file is not a list of records: ${this.filePath}`);
    }
    this.records = records;
  }

  /**
   * Validates, chains and persists one conversion attempt. Throws HistoryError
   * (400) on invalid input. A persistence failure rejects, and the caller must
   * then block the download.
   */
  async record(input: unknown, user: HistoryUser | null | undefined): Promise<PresentedRecord> {
    const clean = sanitizeInput(input);
    if (!user || typeof user.id !== "string") {
      throw new HistoryError("A signed-in user is required.", 401);
    }
    return this.serialize(async () => {
      const previous = this.records[this.records.length - 1] || null;
      const sequence = previous ? previous.sequence + 1 : 1;
      const timestamp = this.now().toISOString();
      const subjectKey = clean.subject ? this.subjectKey(clean.subject, clean.reportType, clean.period) : null;

      let supersedes: string | null = null;
      let docControlNo: string | null = null;
      if (clean.outcome === "SUCCESS") {
        docControlNo = `DCN-${timestamp.slice(0, 4)}-${String(sequence).padStart(6, "0")}`;
        if (subjectKey) {
          const earlier = this.latestSuccessFor(subjectKey);
          supersedes = earlier ? earlier.id : null;
        }
      }

      const draft: HistoryDraft = {
        id: randomUUID(),
        sequence,
        timestamp,
        userId: user.id,
        userEmail: typeof user.email === "string" ? user.email : null,
        userRole: typeof user.role === "string" ? user.role : null,
        sourceMode: clean.sourceMode,
        reportType: clean.reportType,
        period: clean.period,
        outcome: clean.outcome,
        reasonCategory: clean.reasonCategory,
        recordCounts: clean.recordCounts,
        controlTotals: clean.controlTotals,
        reconciliation: clean.reconciliation,
        datFile: clean.datFile,
        source: clean.source,
        docControlNo,
        subjectKey,
        supersedes,
        prevHash: previous ? previous.hash : null
      };
      const record: HistoryRecord = Object.assign(draft, { hash: hashRecord(draft) });

      this.records.push(record);
      try {
        await this.persist();
      } catch (error) {
        this.records.pop();
        throw error;
      }
      return this.present(record);
    });
  }

  subjectKey(subject: HistorySubject, reportType: string, period: string): string {
    // Non-null: initialize() always sets the key before the store is used.
    return createHmac("sha256", this.key!)
      .update(`${subject.agentTin}|${subject.agentBranch}|${reportType}|${period}`)
      .digest("hex");
  }

  latestSuccessFor(subjectKey: string): HistoryRecord | null {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      // Non-null: i is within 0..length-1.
      const item = this.records[i]!;
      if (item.subjectKey === subjectKey && item.outcome === "SUCCESS") return item;
    }
    return null;
  }

  // Supersession is derived at read time, so stored records never change.
  supersededBy(id: string): string | null {
    const later = this.records.find((item) => item.supersedes === id);
    return later ? later.id : null;
  }

  present(record: HistoryRecord): PresentedRecord {
    const { subjectKey, ...rest } = record;
    return { ...rest, supersededBy: this.supersededBy(record.id) };
  }

  list(filters: Record<string, unknown> = {}, scopeUserId: string | null = null): PresentedRecord[] {
    const f = normalizeFilters(filters);
    const result: PresentedRecord[] = [];
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      // Non-null: i is within 0..length-1.
      const item = this.records[i]!;
      if (scopeUserId && item.userId !== scopeUserId) continue;
      if (f.userId && item.userId !== f.userId) continue;
      if (f.reportType && item.reportType !== f.reportType) continue;
      if (f.period && item.period !== f.period) continue;
      if (f.sourceMode && item.sourceMode !== f.sourceMode) continue;
      if (f.outcome && item.outcome !== f.outcome) continue;
      const day = item.timestamp.slice(0, 10);
      if (f.from && day < f.from) continue;
      if (f.to && day > f.to) continue;
      result.push(this.present(item));
      if (result.length >= f.limit) break;
    }
    return result;
  }

  get(id: string, scopeUserId: string | null = null): PresentedRecord | null {
    const item = this.records.find((record) => record.id === id);
    if (!item || (scopeUserId && item.userId !== scopeUserId)) return null;
    return this.present(item);
  }

  // Full supersession chain, oldest first, limited to records in scope.
  chainFor(id: string, scopeUserId: string | null = null): PresentedRecord[] {
    const byId = new Map(this.records.map((record): [string, HistoryRecord] => [record.id, record]));
    let start = byId.get(id);
    if (!start) return [];
    const seen = new Set<string>();
    while (start.supersedes && byId.has(start.supersedes) && !seen.has(start.id)) {
      seen.add(start.id);
      // Non-null: byId.has(start.supersedes) was checked in the loop condition.
      start = byId.get(start.supersedes)!;
    }
    const chain: PresentedRecord[] = [];
    let current: HistoryRecord | null | undefined = start;
    seen.clear();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (!scopeUserId || current.userId === scopeUserId) chain.push(this.present(current));
      const next = this.supersededBy(current.id);
      current = next ? byId.get(next) : null;
    }
    return chain;
  }

  findByDatHash(sha256: unknown, scopeUserId: string | null = null): PresentedRecord[] {
    const hash = String(sha256 || "").toLowerCase();
    if (!SHA256.test(hash)) {
      throw new HistoryError("sha256 must be a 64-character hexadecimal SHA-256 hash.");
    }
    return this.records
      .filter((item) => item.datFile && item.datFile.sha256 === hash)
      .filter((item) => !scopeUserId || item.userId === scopeUserId)
      .map((item) => this.present(item))
      .reverse();
  }

  verifyChain(): { ok: boolean; checked: number; brokenAt: string | null } {
    let previousHash: string | null = null;
    for (let i = 0; i < this.records.length; i += 1) {
      // Non-null: i is within 0..length-1.
      const item = this.records[i]!;
      const expectedSequence = i + 1;
      if (item.prevHash !== previousHash || item.sequence !== expectedSequence || hashRecord(item) !== item.hash) {
        return { ok: false, checked: i, brokenAt: item && item.id ? item.id : null };
      }
      previousHash = item.hash;
    }
    return { ok: true, checked: this.records.length, brokenAt: null };
  }

  /**
   * 8.4: every CONVERSION audit entry written since history began carries a
   * conversionId that matches exactly one history record, and vice versa.
   * Audit entries without a conversionId predate Phase 8 and are counted as
   * legacy. Audit entries older than the oldest retained one (2,000 cap) are
   * not available, so history records older than that window are skipped.
   */
  reconcileWithAudit(auditLogs: unknown) {
    const conversions: AuditLike[] = (Array.isArray(auditLogs) ? auditLogs : [])
      .filter((entry) => entry && entry.action === "CONVERSION");
    const ids = new Map<string, number>();
    let legacy = 0;
    for (const entry of conversions) {
      const match = /(?:^|;\s*)conversionId=([0-9a-f-]{36})/.exec(entry.details || "");
      if (!match) {
        legacy += 1;
        continue;
      }
      // Non-null: the regular expression has exactly one capture group, set whenever it matches.
      const conversionId = match[1]!;
      ids.set(conversionId, (ids.get(conversionId) || 0) + 1);
    }
    const known = new Set(this.records.map((record) => record.id));
    const auditWithoutHistory = [...ids.keys()].filter((id) => !known.has(id));
    const duplicateAudit = [...ids.entries()].filter(([, count]) => count > 1).map(([id]) => id);

    const oldestAudit = conversions.reduce<string | null>(
      (min, entry) => (!min || entry.timestamp < min ? entry.timestamp : min), null
    );
    const historyWithoutAudit = this.records
      .filter((record) => oldestAudit && record.timestamp >= oldestAudit && !ids.has(record.id))
      .map((record) => record.id);

    return {
      ok: !auditWithoutHistory.length && !historyWithoutAudit.length && !duplicateAudit.length,
      historyRecords: this.records.length,
      auditConversions: conversions.length,
      legacyAuditEntries: legacy,
      auditWithoutHistory,
      historyWithoutAudit,
      duplicateAudit
    };
  }

  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async persist(): Promise<void> {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(this.records, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.rm(temporaryPath, { force: true });
      throw error;
    }
  }
}

async function loadOrCreateKey(keyFilePath: string): Promise<Buffer> {
  if (process.env.DAT_HISTORY_KEY) {
    return Buffer.from(process.env.DAT_HISTORY_KEY, "utf8");
  }
  try {
    const hex = (await fs.readFile(keyFilePath, "utf8")).trim();
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error(`The conversion history key file is not valid: ${keyFilePath}`);
    }
    return Buffer.from(hex, "hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  await fs.writeFile(keyFilePath, `${key.toString("hex")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return key;
}

function hashRecord(record: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const key of HASHED_KEYS) ordered[key] = record[key] === undefined ? null : record[key];
  return createHash("sha256")
    .update(`${record.prevHash || ""}\n${JSON.stringify(ordered)}`)
    .digest("hex");
}

function fail(message: string): never {
  throw new HistoryError(message);
}

function count(value: unknown): number {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

function sanitizeInput(input: unknown): SanitizedInput {
  const body: RawBody = input && typeof input === "object" ? input : {};

  if (!SOURCE_MODES.has(body.sourceMode)) fail("sourceMode is not a supported source mode.");
  if (!REPORT_TYPES.has(body.reportType)) fail("reportType is not a supported form or report.");
  if (!PERIOD.test(String(body.period || ""))) fail("period must be a reporting month (YYYY-MM).");
  if (!OUTCOMES.has(body.outcome)) fail("outcome must be SUCCESS, FAILED or BLOCKED.");

  let reasonCategory = null;
  if (body.outcome !== "SUCCESS") {
    // Non-null (both REASONS lookups below): outcome passed the OUTCOMES check above, so here it is FAILED or BLOCKED.
    if (!REASONS[body.outcome]!.has(body.reasonCategory)) {
      fail(`reasonCategory must be one of: ${[...REASONS[body.outcome]!].join(", ")}.`);
    }
    reasonCategory = body.reasonCategory;
  }

  const counts = body.recordCounts && typeof body.recordCounts === "object" ? body.recordCounts : {};
  const recordCounts = {
    totalRows: count(counts.totalRows),
    validRecords: count(counts.validRecords),
    errorCount: count(counts.errorCount)
  };

  const controlTotals: Record<string, number> = {};
  if (body.controlTotals && typeof body.controlTotals === "object") {
    for (const [key, value] of Object.entries(body.controlTotals).slice(0, 12)) {
      if (/^[a-z_]{1,40}$/.test(key) && Number.isFinite(Number(value))) {
        controlTotals[key] = Number(Number(value).toFixed(2));
      }
    }
  }

  const rec = body.reconciliation && typeof body.reconciliation === "object" ? body.reconciliation : null;
  const triState = (value: unknown): boolean | null => (value === true || value === false ? value : null);
  const reconciliation = rec ? {
    sourceRecords: count(rec.sourceRecords),
    datDetailRecords: count(rec.datDetailRecords),
    recordsMatch: triState(rec.recordsMatch),
    grandTotalMatches: triState(rec.grandTotalMatches),
    sapDocumentsMatch: triState(rec.sapDocumentsMatch)
  } : null;

  let datFile: DatFileInfo | null = null;
  if (body.outcome === "SUCCESS") {
    const dat = body.datFile && typeof body.datFile === "object" ? body.datFile : {};
    const sha256 = String(dat.sha256 || "").toLowerCase();
    if (!SHA256.test(sha256)) fail("datFile.sha256 must be the SHA-256 hash of the generated DAT file.");
    if (!LINE_ENDINGS.has(dat.lineEndings)) fail("datFile.lineEndings must be CRLF, LF, MIXED or NONE.");
    if (!(count(dat.bytes) > 0)) fail("datFile.bytes must be the size of the generated DAT file.");
    datFile = { sha256, bytes: count(dat.bytes), recordCount: count(dat.recordCount), lineEndings: dat.lineEndings };
    if (!reconciliation) fail("reconciliation is required for a successful conversion.");
  }

  const source = sanitizeSource(body.source, body.sourceMode, body.outcome === "SUCCESS");

  // Used only to derive the keyed subjectKey; never stored.
  let subject: HistorySubject | null = null;
  if (body.subject && typeof body.subject === "object") {
    const agentTin = String(body.subject.agentTin || "").replace(/\D/g, "");
    const agentBranch = String(body.subject.agentBranch || "").replace(/\D/g, "");
    if (TIN.test(agentTin) && BRANCH.test(agentBranch)) {
      subject = { agentTin, agentBranch: agentBranch.padStart(5, "0") };
    }
  }

  return {
    sourceMode: body.sourceMode,
    reportType: body.reportType,
    period: body.period,
    outcome: body.outcome,
    reasonCategory,
    recordCounts,
    controlTotals: Object.keys(controlTotals).length ? controlTotals : null,
    reconciliation,
    datFile,
    source,
    subject
  };
}

function sanitizeSource(input: unknown, sourceMode: string, required: boolean): SourceInfo {
  const src: RawBody = input && typeof input === "object" ? input : {};
  const sha256 = String(src.sha256 || "").toLowerCase();
  const hash = SHA256.test(sha256) ? sha256 : null;
  if (required && !hash) fail("source.sha256 must be the SHA-256 fingerprint of the source.");

  if (sourceMode === "sap-pull") {
    const from = DATE.test(String(src.from || "")) ? src.from : null;
    const to = DATE.test(String(src.to || "")) ? src.to : null;
    return {
      kind: "SAP_PULL",
      connectionName: typeof src.connectionName === "string" ? src.connectionName.slice(0, 80) : null,
      dateRange: from && to ? { from, to } : null,
      docEntryListSha256: hash,
      documentCount: count(src.documentCount)
    };
  }
  if (sourceMode === "sql-json") {
    return { kind: "SQL_JSON", payloadSha256: hash };
  }
  return {
    kind: "EXCEL",
    workbookSha256: hash,
    // Excel caps sheet names at 31 characters.
    worksheetName: typeof src.worksheetName === "string" ? src.worksheetName.slice(0, 31) : null
  };
}

function normalizeFilters(filters: Record<string, unknown>) {
  const value = (key: string, test: (v: string) => boolean): string | null => {
    const raw = filters[key];
    return typeof raw === "string" && raw && test(raw) ? raw : null;
  };
  const limit = Math.min(Math.max(1, Number(filters.limit) || 200), 5000);
  return {
    from: value("from", (v) => DATE.test(v)),
    to: value("to", (v) => DATE.test(v)),
    reportType: value("reportType", (v) => REPORT_TYPES.has(v)),
    period: value("period", (v) => PERIOD.test(v)),
    sourceMode: value("sourceMode", (v) => SOURCE_MODES.has(v)),
    outcome: value("outcome", (v) => OUTCOMES.has(v)),
    userId: value("userId", (v) => v.length <= 64),
    limit
  };
}

function createConversionHistoryStore(filePath: string, options?: HistoryStoreOptions): ConversionHistoryStore {
  return new ConversionHistoryStore(filePath, options);
}

export {
  createConversionHistoryStore,
  ConversionHistoryStore,
  HistoryError,
  hashRecord
};
export type {
  HistoryRecord, PresentedRecord, HistoryUser, HistoryStoreOptions, SanitizedInput,
  CountSummary, ReconciliationSummary, DatFileInfo, SourceInfo
};
