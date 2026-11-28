// DAT conversion history (Milestones Phase 8).
//
// One record per conversion attempt. Records are append-only and hash-chained
// (same scheme as the planned audit chain in 1.1 / SA-13), so editing or
// removing a stored record is detected by verifyChain(). The store never holds
// payee TINs, names, addresses or source-row values, and it does not store the
// withholding agent's TIN, branch or the DAT filename (decision pending, 8.3):
// regenerations are linked through a keyed HMAC of agent TIN + branch + form +
// period, which cannot be reversed without the server-side key.

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, createHmac, randomBytes, randomUUID } = require("node:crypto");

const REPORT_TYPES = new Set([
  "1600VT", "1601EQ", "2550M", "2550Q",
  "AT", "CRB", "DJ", "CMJ", "DMJ", "GJ", "GL", "IJ", "PJ", "SJ"
]);
const SOURCE_MODES = new Set(["data-only", "bir-report", "sql-json", "sap-pull"]);
const OUTCOMES = new Set(["SUCCESS", "FAILED", "BLOCKED"]);
// Reason categories only, never free text.
const REASONS = {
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
const HASHED_KEYS = [
  "id", "sequence", "timestamp", "userId", "userEmail", "userRole",
  "sourceMode", "reportType", "period", "outcome", "reasonCategory",
  "recordCounts", "controlTotals", "reconciliation", "datFile", "source",
  "docControlNo", "subjectKey", "supersedes", "prevHash"
];

class HistoryError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

class ConversionHistoryStore {
  constructor(filePath, { keyFilePath = `${filePath}.key`, now = () => new Date() } = {}) {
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

    let contents;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    let records;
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
  async record(input, user) {
    const clean = sanitizeInput(input);
    if (!user || typeof user.id !== "string") {
      throw new HistoryError("A signed-in user is required.", 401);
    }
    return this.serialize(async () => {
      const previous = this.records[this.records.length - 1] || null;
      const sequence = previous ? previous.sequence + 1 : 1;
      const timestamp = this.now().toISOString();
      const subjectKey = clean.subject ? this.subjectKey(clean.subject, clean.reportType, clean.period) : null;

      let supersedes = null;
      let docControlNo = null;
      if (clean.outcome === "SUCCESS") {
        docControlNo = `DCN-${timestamp.slice(0, 4)}-${String(sequence).padStart(6, "0")}`;
        if (subjectKey) {
          const earlier = this.latestSuccessFor(subjectKey);
          supersedes = earlier ? earlier.id : null;
        }
      }

      const record = {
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
      record.hash = hashRecord(record);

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

  subjectKey(subject, reportType, period) {
    return createHmac("sha256", this.key)
      .update(`${subject.agentTin}|${subject.agentBranch}|${reportType}|${period}`)
      .digest("hex");
  }

  latestSuccessFor(subjectKey) {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const item = this.records[i];
      if (item.subjectKey === subjectKey && item.outcome === "SUCCESS") return item;
    }
    return null;
  }

  // Supersession is derived at read time, so stored records never change.
  supersededBy(id) {
    const later = this.records.find((item) => item.supersedes === id);
    return later ? later.id : null;
  }

  present(record) {
    const { subjectKey, ...rest } = record;
    return { ...rest, supersededBy: this.supersededBy(record.id) };
  }

  list(filters = {}, scopeUserId = null) {
    const f = normalizeFilters(filters);
    const result = [];
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const item = this.records[i];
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

  get(id, scopeUserId = null) {
    const item = this.records.find((record) => record.id === id);
    if (!item || (scopeUserId && item.userId !== scopeUserId)) return null;
    return this.present(item);
  }

  // Full supersession chain, oldest first, limited to records in scope.
  chainFor(id, scopeUserId = null) {
    const byId = new Map(this.records.map((record) => [record.id, record]));
    let start = byId.get(id);
    if (!start) return [];
    const seen = new Set();
    while (start.supersedes && byId.has(start.supersedes) && !seen.has(start.id)) {
      seen.add(start.id);
      start = byId.get(start.supersedes);
    }
    const chain = [];
    let current = start;
    seen.clear();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (!scopeUserId || current.userId === scopeUserId) chain.push(this.present(current));
      const next = this.supersededBy(current.id);
      current = next ? byId.get(next) : null;
    }
    return chain;
  }

  findByDatHash(sha256, scopeUserId = null) {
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

  verifyChain() {
    let previousHash = null;
    for (let i = 0; i < this.records.length; i += 1) {
      const item = this.records[i];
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
  reconcileWithAudit(auditLogs) {
    const conversions = (Array.isArray(auditLogs) ? auditLogs : [])
      .filter((entry) => entry && entry.action === "CONVERSION");
    const ids = new Map();
    let legacy = 0;
    for (const entry of conversions) {
      const match = /(?:^|;\s*)conversionId=([0-9a-f-]{36})/.exec(entry.details || "");
      if (!match) {
        legacy += 1;
        continue;
      }
      ids.set(match[1], (ids.get(match[1]) || 0) + 1);
    }
    const known = new Set(this.records.map((record) => record.id));
    const auditWithoutHistory = [...ids.keys()].filter((id) => !known.has(id));
    const duplicateAudit = [...ids.entries()].filter(([, count]) => count > 1).map(([id]) => id);

    const oldestAudit = conversions.reduce(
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

  serialize(operation) {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async persist() {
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

async function loadOrCreateKey(keyFilePath) {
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
    if (error.code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  await fs.writeFile(keyFilePath, `${key.toString("hex")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return key;
}

function hashRecord(record) {
  const ordered = {};
  for (const key of HASHED_KEYS) ordered[key] = record[key] === undefined ? null : record[key];
  return createHash("sha256")
    .update(`${record.prevHash || ""}\n${JSON.stringify(ordered)}`)
    .digest("hex");
}

function fail(message) {
  throw new HistoryError(message);
}

function count(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

function sanitizeInput(input) {
  const body = input && typeof input === "object" ? input : {};

  if (!SOURCE_MODES.has(body.sourceMode)) fail("sourceMode is not a supported source mode.");
  if (!REPORT_TYPES.has(body.reportType)) fail("reportType is not a supported form or report.");
  if (!PERIOD.test(String(body.period || ""))) fail("period must be a reporting month (YYYY-MM).");
  if (!OUTCOMES.has(body.outcome)) fail("outcome must be SUCCESS, FAILED or BLOCKED.");

  let reasonCategory = null;
  if (body.outcome !== "SUCCESS") {
    if (!REASONS[body.outcome].has(body.reasonCategory)) {
      fail(`reasonCategory must be one of: ${[...REASONS[body.outcome]].join(", ")}.`);
    }
    reasonCategory = body.reasonCategory;
  }

  const counts = body.recordCounts && typeof body.recordCounts === "object" ? body.recordCounts : {};
  const recordCounts = {
    totalRows: count(counts.totalRows),
    validRecords: count(counts.validRecords),
    errorCount: count(counts.errorCount)
  };

  const controlTotals = {};
  if (body.controlTotals && typeof body.controlTotals === "object") {
    for (const [key, value] of Object.entries(body.controlTotals).slice(0, 12)) {
      if (/^[a-z_]{1,40}$/.test(key) && Number.isFinite(Number(value))) {
        controlTotals[key] = Number(Number(value).toFixed(2));
      }
    }
  }

  const rec = body.reconciliation && typeof body.reconciliation === "object" ? body.reconciliation : null;
  const triState = (value) => (value === true || value === false ? value : null);
  const reconciliation = rec ? {
    sourceRecords: count(rec.sourceRecords),
    datDetailRecords: count(rec.datDetailRecords),
    recordsMatch: triState(rec.recordsMatch),
    grandTotalMatches: triState(rec.grandTotalMatches),
    sapDocumentsMatch: triState(rec.sapDocumentsMatch)
  } : null;

  let datFile = null;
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
  let subject = null;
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

function sanitizeSource(input, sourceMode, required) {
  const src = input && typeof input === "object" ? input : {};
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

function normalizeFilters(filters) {
  const value = (key, test) => {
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

function createConversionHistoryStore(filePath, options) {
  return new ConversionHistoryStore(filePath, options);
}

module.exports = {
  createConversionHistoryStore,
  ConversionHistoryStore,
  HistoryError,
  hashRecord
};
