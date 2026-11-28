import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

type RecordCounts = { totalRows: number; validRecords: number; errorCount: number };

type AuditEntry = {
  id: string;
  timestamp: string;
  userId: string | null;
  userEmail: string | null;
  action: string;
  reportType: string | null;
  recordCounts: RecordCounts | null;
  controlTotals: Record<string, number> | null;
  status: "SUCCESS" | "FAILED";
  details: string | null;
};

type LogEventInput = {
  userId?: string | null;
  userEmail?: string | null;
  action?: string;
  reportType?: string | null;
  recordCounts?: unknown;
  controlTotals?: unknown;
  status?: string;
  details?: string | null;
};

type GetLogsOptions = { limit?: unknown; userId?: string | null };

class AuditStore {
  filePath: string;
  logs: AuditEntry[];
  writeQueue: Promise<unknown>;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.logs = [];
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    try {
      const records: unknown = JSON.parse(contents);
      if (Array.isArray(records)) {
        this.logs = records as AuditEntry[];
      }
    } catch {
      this.logs = [];
    }
  }

  logEvent({
    userId = null,
    userEmail = null,
    action,
    reportType = null,
    recordCounts = null,
    controlTotals = null,
    status = "SUCCESS",
    details = null
  }: LogEventInput): Promise<AuditEntry> {
    return this.serialize(async () => {
      // Strictly sanitize: Never log taxpayer TIN, names, addresses, or record data
      const entry: AuditEntry = {
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        userId: typeof userId === "string" ? userId : null,
        userEmail: typeof userEmail === "string" ? userEmail : null,
        action: String(action || "UNKNOWN"),
        reportType: typeof reportType === "string" ? reportType : null,
        recordCounts: sanitizeRecordCounts(recordCounts),
        controlTotals: sanitizeControlTotals(controlTotals),
        status: status === "FAILED" ? "FAILED" : "SUCCESS",
        details: typeof details === "string" ? details.slice(0, 200) : null
      };

      this.logs.unshift(entry);
      // Keep up to 2000 log entries in file
      if (this.logs.length > 2000) {
        this.logs = this.logs.slice(0, 2000);
      }

      await this.persist();
      return entry;
    });
  }

  getLogs({ limit = 100, userId = null }: GetLogsOptions = {}): AuditEntry[] {
    let result = this.logs;
    if (userId) {
      result = result.filter((entry) => entry.userId === userId);
    }
    const max = Math.min(Math.max(1, Number(limit) || 100), 500);
    return result.slice(0, max);
  }

  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async persist(): Promise<void> {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(this.logs, null, 2)}\n`, {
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

function sanitizeRecordCounts(input: unknown): RecordCounts | null {
  if (!input || typeof input !== "object") {
    return null;
  }
  const counts = input as Record<string, unknown>;
  return {
    totalRows: Number.isFinite(Number(counts.totalRows)) ? Number(counts.totalRows) : 0,
    validRecords: Number.isFinite(Number(counts.validRecords)) ? Number(counts.validRecords) : 0,
    errorCount: Number.isFinite(Number(counts.errorCount)) ? Number(counts.errorCount) : 0
  };
}

function sanitizeControlTotals(totals: unknown): Record<string, number> | null {
  if (!totals || typeof totals !== "object") {
    return null;
  }
  const clean: Record<string, number> = {};
  for (const [key, val] of Object.entries(totals)) {
    // Only accept numeric control totals, never strings, names, or identifiers
    if (Number.isFinite(Number(val))) {
      clean[key] = Number(Number(val).toFixed(2));
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

function createAuditStore(filePath: string): AuditStore {
  return new AuditStore(filePath);
}

export { createAuditStore, AuditStore };
export type { AuditEntry, LogEventInput, GetLogsOptions };
