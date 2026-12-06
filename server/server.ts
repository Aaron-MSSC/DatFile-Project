import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createAuthStore, SESSION_TTL_MS } from "./auth.ts";
import type { AuthStore, PublicUser, StatusError } from "./auth.ts";
import { createAuditStore } from "./audit.ts";
import type { AuditStore } from "./audit.ts";
import { isJournalReport } from "../shared/sap-journals.ts";
import { ConnectorError, createSapConnector, loadConnectorConfig } from "./sap-connector.ts";
import type { ConnectorConfig, SapConnector } from "./sap-connector.ts";
import { createEntityStore } from "./entities.ts";
import type { EntityStore } from "./entities.ts";
import { createConversionHistoryStore, HistoryError } from "./history.ts";
import type { ConversionHistoryStore } from "./history.ts";

// The SAP connector settings and the connector built from them.
export type SapBundle = { config: ConnectorConfig; connector: SapConnector };

// Parsed request body. readJsonBody guarantees a JSON object; the stores
// validate every field they use, so values stay untyped at this boundary.
type JsonBody = Record<string, any>;

const root = path.resolve(import.meta.dirname, "..");
const SESSION_COOKIE = "dat_converter_session";
const files = new Map<string, [string, string]>([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/build/app.js", ["public/build/app.js", "text/javascript; charset=utf-8"]],
  ["/build/app.js.map", ["public/build/app.js.map", "application/json; charset=utf-8"]],
  ["/schemas/0619F.schema.json", ["Documentation/SQL_to_JSON/0619F.schema.json", "application/json; charset=utf-8"]],
  ["/schemas/1601EQ-return.schema.json", ["Documentation/SQL_to_JSON/1601EQ-return.schema.json", "application/json; charset=utf-8"]],
  ["/schemas/1601FQ.schema.json", ["Documentation/SQL_to_JSON/1601FQ.schema.json", "application/json; charset=utf-8"]],
  ["/schemas/2306.schema.json", ["Documentation/SQL_to_JSON/2306.schema.json", "application/json; charset=utf-8"]],
  ["/schemas/2550M.schema.json", ["Documentation/SQL_to_JSON/2550M.schema.json", "application/json; charset=utf-8"]],
  ["/schemas/2550Q.schema.json", ["Documentation/SQL_to_JSON/2550Q.schema.json", "application/json; charset=utf-8"]],
  ["/vendor/xlsx.full.min.js", ["node_modules/xlsx/dist/xlsx.full.min.js", "text/javascript; charset=utf-8"]],
  ["/assets/coreseed-mark.png", ["assets/coreseed-mark.png", "image/png"]],
  ["/assets/coreseed-wordmark-black.png", ["assets/coreseed-wordmark-black.png", "image/png"]],
  ["/assets/coreseed-wordmark-white.png", ["assets/coreseed-wordmark-white.png", "image/png"]],
  ["/assets/coreseed-logo-white.png", ["assets/coreseed-logo-white.png", "image/png"]]
]);

export function createServer(
  authStore?: AuthStore | null,
  auditStore?: AuditStore | null,
  sapConnector?: SapBundle | null,
  entityStore?: EntityStore | null,
  historyStore?: ConversionHistoryStore | null
): http.Server {
  // Without an initialized store the entity endpoints answer 503 instead of
  // serving an empty list that could be mistaken for "no saved entities".
  const entities = entityStore || null;
  // Likewise, without a history store conversions cannot be recorded, so the
  // history endpoints answer 503 and the browser blocks the download.
  const history = historyStore || null;
  const store = authStore || createAuthStore(
    process.env.DAT_AUTH_FILE || path.join(root, "data", "users.json")
  );
  const audit = auditStore || createAuditStore(
    process.env.DAT_AUDIT_FILE || path.join(root, "data", "audit.json")
  );
  const sap = sapConnector || (() => {
    const config = loadConnectorConfig();
    return { config, connector: createSapConnector(config) };
  })();

  return http.createServer(async (request, response) => {
    try {
      let requestUrl: URL;
      try {
        // Non-null: request.url is always set on a request received by an http.Server.
        requestUrl = new URL(request.url!, "http://localhost");
      } catch {
        const error: StatusError = new Error("Invalid request URL.");
        error.statusCode = 400;
        throw error;
      }

      if (requestUrl.pathname.startsWith("/api/")) {
        await handleApiRequest(request, response, requestUrl, store, audit, sap, entities, history);
        return;
      }

      const file = files.get(requestUrl.pathname);
      if (!file || (request.method !== "GET" && request.method !== "HEAD")) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found");
        return;
      }

      const filePath = path.join(root, file[0]);
      fs.stat(filePath, (statError, stat) => {
        if (statError || !stat.isFile()) {
          response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          response.end("Required application file is missing.");
          return;
        }

        writeSecurityHeaders(response);
        response.writeHead(200, {
          "Content-Type": file[1],
          "Content-Length": stat.size,
          "Cache-Control": "no-store"
        });

        if (request.method === "HEAD") {
          response.end();
          return;
        }

        fs.createReadStream(filePath).pipe(response);
      });
    } catch (error: any) {
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      if (error.statusCode >= 400 && error.statusCode < 500) {
        const message = error.statusCode === 413
          ? "Request body is too large."
          : error.message;
        sendJson(response, error.statusCode, { error: message });
        return;
      }
      console.error("Request failed:", error);
      sendJson(response, 500, { error: "The request could not be completed." });
    }
  });
}

async function handleApiRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  requestUrl: URL,
  store: AuthStore,
  audit: AuditStore,
  sap: SapBundle,
  entities: EntityStore | null,
  history: ConversionHistoryStore | null
): Promise<void> {
  const pathname = requestUrl.pathname;
  writeSecurityHeaders(response);
  response.setHeader("Cache-Control", "no-store");

  // 1. Session check
  if (pathname === "/api/session" && request.method === "GET") {
    const token = getCookie(request, SESSION_COOKIE);
    sendJson(response, 200, { user: store.getSession(token) });
    return;
  }

  // 2. Logout
  if (pathname === "/api/logout" && request.method === "POST") {
    const token = getCookie(request, SESSION_COOKIE);
    const user = store.getSession(token);
    if (user) {
      await audit.logEvent({
        userId: user.id,
        userEmail: user.email,
        action: "LOGOUT",
        status: "SUCCESS"
      });
    }
    store.deleteSession(token);
    clearSessionCookie(response);
    sendJson(response, 200, { ok: true });
    return;
  }

  // 3. Register & Login
  if ((pathname === "/api/register" || pathname === "/api/login") &&
      request.method === "POST") {
    const body = await readJsonBody(request);
    let user;
    let statusCode = 200;

    if (pathname === "/api/register") {
      user = await store.register(body);
      statusCode = 201;
      await audit.logEvent({
        userId: user.id,
        userEmail: user.email,
        action: "USER_REGISTERED",
        status: "SUCCESS",
        details: `Role assigned: ${user.role}`
      });
    } else {
      user = await store.login(body);
      if (!user) {
        await audit.logEvent({
          userEmail: body.email || null,
          action: "LOGIN_FAILED",
          status: "FAILED",
          details: "Invalid email or password"
        });
        sendJson(response, 401, { error: "Email or password is incorrect." });
        return;
      }
      await audit.logEvent({
        userId: user.id,
        userEmail: user.email,
        action: "LOGIN",
        status: "SUCCESS"
      });
    }

    response.setHeader("Set-Cookie", createSessionCookie(store.createSession(user)));
    sendJson(response, statusCode, { user });
    return;
  }

  // 4. Account Recovery Request
  if (pathname === "/api/auth/recover-request" && request.method === "POST") {
    const body = await readJsonBody(request);
    const result = await store.requestRecovery(body.email);
    await audit.logEvent({
      userEmail: body.email || null,
      action: "RECOVERY_REQUESTED",
      status: "SUCCESS"
    });
    sendJson(response, 200, result);
    return;
  }

  // 5. Account Recovery Reset
  if (pathname === "/api/auth/recover-reset" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body.email || !body.recoveryToken || !body.newPassword) {
      const error: StatusError = new Error("Email, recovery token, and new password are required.");
      error.statusCode = 400;
      throw error;
    }
    const user = await store.resetPasswordWithRecovery(body.email, body.recoveryToken, body.newPassword);
    await audit.logEvent({
      userId: user.id,
      userEmail: user.email,
      action: "PASSWORD_RECOVERED",
      status: "SUCCESS"
    });
    sendJson(response, 200, { ok: true, message: "Password updated successfully. Please sign in." });
    return;
  }

  // 6. Retired: conversions are recorded through POST /api/conversions, which
  // writes the history record before the download is released (Phase 8, SA-10).
  if (pathname === "/api/audit/conversion" && request.method === "POST") {
    requireAuth(request, store);
    sendJson(response, 410, { error: "This endpoint was replaced by POST /api/conversions." });
    return;
  }

  // 7. Conversion history (Phase 8)
  if (pathname === "/api/conversions" || pathname.startsWith("/api/conversions/") ||
      pathname === "/api/user/recent-exports") {
    await handleHistoryRequest(request, response, requestUrl, store, audit, history);
    return;
  }

  // 8. Admin User List
  if (pathname === "/api/admin/users" && request.method === "GET") {
    requireAuth(request, store, ["admin"]);
    sendJson(response, 200, { users: store.listUsers() });
    return;
  }

  // 9. Admin Create User
  if (pathname === "/api/admin/users" && request.method === "POST") {
    const admin = requireAuth(request, store, ["admin"]);
    const body = await readJsonBody(request);
    const newUser = await store.register(body);
    await audit.logEvent({
      userId: admin.id,
      userEmail: admin.email,
      action: "ADMIN_CREATE_USER",
      status: "SUCCESS",
      details: `Created user ${newUser.email} with role ${newUser.role}`
    });
    sendJson(response, 201, { user: newUser });
    return;
  }

  // 10. Admin Update User (Role / Status)
  const userPatchMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (userPatchMatch && request.method === "PATCH") {
    const admin = requireAuth(request, store, ["admin"]);
    // Non-null: the pattern has one capture group, set whenever it matches.
    const targetUserId = userPatchMatch[1]!;
    const body = await readJsonBody(request);
    let updated = null;

    if (body.role) {
      updated = await store.updateUserRole(targetUserId, body.role);
      await audit.logEvent({
        userId: admin.id,
        userEmail: admin.email,
        action: "ROLE_UPDATED",
        status: "SUCCESS",
        details: `Updated role for user ${targetUserId} to ${body.role}`
      });
    }

    if (body.status) {
      updated = await store.setUserStatus(targetUserId, body.status);
      await audit.logEvent({
        userId: admin.id,
        userEmail: admin.email,
        action: "STATUS_UPDATED",
        status: "SUCCESS",
        details: `Updated status for user ${targetUserId} to ${body.status}`
      });
    }

    if (!updated) {
      updated = store.getUserById(targetUserId);
    }
    sendJson(response, 200, { user: updated });
    return;
  }

  // 11. Admin Reset User Password
  const userResetMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/reset-password$/);
  if (userResetMatch && request.method === "POST") {
    const admin = requireAuth(request, store, ["admin"]);
    // Non-null: the pattern has one capture group, set whenever it matches.
    const targetUserId = userResetMatch[1]!;
    const body = await readJsonBody(request);
    if (!body.newPassword) {
      const error: StatusError = new Error("newPassword is required.");
      error.statusCode = 400;
      throw error;
    }
    await store.adminResetPassword(targetUserId, body.newPassword);
    await audit.logEvent({
      userId: admin.id,
      userEmail: admin.email,
      action: "ADMIN_RESET_PASSWORD",
      status: "SUCCESS",
      details: `Reset credentials for user ${targetUserId}`
    });
    sendJson(response, 200, { ok: true, message: "Password reset successfully." });
    return;
  }

  // 12. Audit Logs (Admin & Auditor)
  if (pathname === "/api/audit-logs" && request.method === "GET") {
    requireAuth(request, store, ["admin", "auditor"]);
    const limit = requestUrl.searchParams.get("limit") || 100;
    const logs = audit.getLogs({ limit });
    sendJson(response, 200, { logs });
    return;
  }

  // 13. System Status (Admin & Auditor)
  if (pathname === "/api/admin/system-status" && request.method === "GET") {
    requireAuth(request, store, ["admin", "auditor"]);
    const totalConversions = history
      ? history.records.filter((item) => item.outcome === "SUCCESS").length
      : audit.logs.filter((item) => item.action === "CONVERSION").length;
    sendJson(response, 200, {
      status: "healthy",
      uptimeSeconds: Math.floor(process.uptime()),
      nodeVersion: process.version,
      memoryUsage: process.memoryUsage(),
      totalUsers: store.users.size,
      totalConversions,
      conversionHistory: history ? history.verifyChain() : null
    });
    return;
  }

  // 14. SAP Business One connection status (no secrets are returned)
  if (pathname === "/api/connectors/sap/status" && request.method === "GET") {
    requireAuth(request, store, ["admin", "standard"]);
    sendJson(response, 200, {
      configured: Boolean(sap?.config?.configured),
      connectionName: sap?.config?.connectionName || "SAP Business One",
      problems: sap?.config?.configured ? [] : (sap?.config?.errors || [])
    });
    return;
  }

  // 14b. SAP branches for the SJ/PJ branch picker (business-place names only, no taxpayer data)
  if (pathname === "/api/connectors/sap/branches" && request.method === "GET") {
    requireAuth(request, store, ["admin", "standard"]);
    try {
      if (!sap?.connector) {
        throw new ConnectorError("config", "The SAP Business One connection is not configured.", 503);
      }
      sendJson(response, 200, await sap.connector.listJournalBranches());
    } catch (error) {
      if (!(error instanceof ConnectorError)) {
        throw error;
      }
      sendJson(response, error.statusCode, { error: error.message, kind: error.kind });
    }
    return;
  }

  // 15. Manual, operator-initiated SAP Business One pull (withholding reports, SJ, PJ)
  if (pathname === "/api/connectors/sap/pull" && request.method === "POST") {
    const user = requireAuth(request, store, ["admin", "standard"]);
    if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    const body = await readJsonBody(request);
    const reportType = typeof body.reportType === "string" ? body.reportType.slice(0, 10) : "";
    const period = typeof body.period === "string" ? body.period.slice(0, 7) : "";
    const journal = isJournalReport(reportType);
    const sapBranch: unknown = body.sapBranch;
    const connectionName = sap?.config?.connectionName || "SAP Business One";
    // The SAP branch id is a business-place number, not taxpayer data.
    const branchDetail = journal ? `; sapBranch=${typeof sapBranch === "number" && Number.isInteger(sapBranch) ? sapBranch : "none"}` : "";
    const auditDetails = (outcome: string) =>
      `connector=SAPB1; connection=${connectionName}; period=${period}; ${outcome}${branchDetail}`;

    try {
      if (!sap?.connector) {
        throw new ConnectorError("config", "The SAP Business One connection is not configured.", 503);
      }
      const pull = journal
        ? await sap.connector.pullJournal({ reportType, period, sapBranch })
        : await sap.connector.pullWithholding({ reportType, period });
      const documentCount = pull.listings.reduce((sum, listing) => sum + listing.documents.length, 0);
      const scannedCount = pull.listings.reduce((sum, listing) => sum + (Number(listing.scannedCount) || 0), 0);
      await audit.logEvent({
        userId: user.id,
        userEmail: user.email,
        action: "SAP_PULL",
        reportType,
        recordCounts: { totalRows: scannedCount, validRecords: documentCount, errorCount: 0 },
        status: "SUCCESS",
        details: auditDetails(`range=${pull.from}..${pull.to}`)
      });
      sendJson(response, 200, pull);
    } catch (error) {
      if (!(error instanceof ConnectorError)) {
        throw error;
      }
      await audit.logEvent({
        userId: user.id,
        userEmail: user.email,
        action: "SAP_PULL",
        reportType,
        recordCounts: { totalRows: 0, validRecords: 0, errorCount: 1 },
        status: "FAILED",
        details: auditDetails(`error=${error.kind}`)
      });
      sendJson(response, error.statusCode, { error: error.message, kind: error.kind });
    }
    return;
  }

  // 16. Saved withholding-agent entities for step-3 auto-fill. TINs and names
  // are returned only to signed-in users and are never written to the audit trail.
  if (pathname === "/api/entities" && (request.method === "GET" || request.method === "POST")) {
    const user = requireAuth(request, store, ["admin", "standard"]);
    if (!entities) {
      sendJson(response, 503, { error: "Saved entities are not available on this server." });
      return;
    }
    if (request.method === "GET") {
      sendJson(response, 200, { entities: entities.list() });
      return;
    }
    if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    const body = await readJsonBody(request);
    const result = await entities.upsert(body, user.id);
    if (result.errors) {
      sendJson(response, 400, { error: result.errors.join(" "), errors: result.errors });
      return;
    }
    await audit.logEvent({
      userId: user.id,
      userEmail: user.email,
      action: result.created ? "ENTITY_CREATED" : "ENTITY_UPDATED",
      status: "SUCCESS"
    });
    sendJson(response, result.created ? 201 : 200, { entity: result.entity, created: result.created });
    return;
  }

  sendJson(response, 404, { error: "Not found." });
}

async function handleHistoryRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  requestUrl: URL,
  store: AuthStore,
  audit: AuditStore,
  history: ConversionHistoryStore | null
): Promise<void> {
  const pathname = requestUrl.pathname;
  const user = requireAuth(request, store);
  if (!history) {
    sendJson(response, 503, { error: "Conversion history is not available on this server." });
    return;
  }
  // Standard Users see only their own conversions; Administrators and Auditors see all.
  const scope = user.role === "admin" || user.role === "auditor" ? null : user.id;

  if (pathname === "/api/conversions" && request.method === "POST") {
    if (user.role !== "admin" && user.role !== "standard") {
      sendJson(response, 403, { error: "You do not have permission to access this resource." });
      return;
    }
    if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    const body = await readJsonBody(request);
    let record;
    try {
      record = await history.record(body, user);
    } catch (error: any) {
      if (error instanceof HistoryError) {
        sendJson(response, error.statusCode, { error: error.message });
        return;
      }
      console.error("Conversion history could not be saved:", error.code || error.name);
      sendJson(response, 503, { error: "The conversion could not be recorded in the history, so the download was blocked. Try again or contact an administrator." });
      return;
    }
    // One CONVERSION audit entry per history record (8.4). Metadata only.
    await audit.logEvent({
      userId: user.id,
      userEmail: user.email,
      action: "CONVERSION",
      reportType: record.reportType,
      recordCounts: record.recordCounts,
      controlTotals: record.controlTotals,
      status: record.outcome === "SUCCESS" ? "SUCCESS" : "FAILED",
      details: `conversionId=${record.id}; sourceMode=${record.sourceMode}; outcome=${record.outcome}` +
        (record.reasonCategory ? `; reason=${record.reasonCategory}` : "")
    });
    sendJson(response, 201, { record });
    return;
  }

  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  if (pathname === "/api/user/recent-exports") {
    sendJson(response, 200, { recentExports: history.list({ limit: 20 }, user.id) });
    return;
  }

  if (pathname === "/api/conversions") {
    const filters = Object.fromEntries(requestUrl.searchParams.entries());
    sendJson(response, 200, { records: history.list(filters, scope) });
    return;
  }

  if (pathname === "/api/conversions/verify") {
    try {
      const matches = history.findByDatHash(requestUrl.searchParams.get("sha256"), scope);
      sendJson(response, 200, { matches });
    } catch (error) {
      if (!(error instanceof HistoryError)) throw error;
      sendJson(response, error.statusCode, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/conversions/integrity") {
    if (scope) {
      sendJson(response, 403, { error: "You do not have permission to access this resource." });
      return;
    }
    sendJson(response, 200, {
      chain: history.verifyChain(),
      auditReconciliation: history.reconcileWithAudit(audit.logs)
    });
    return;
  }

  const match = pathname.match(/^\/api\/conversions\/([0-9a-f-]{36})$/);
  if (match) {
    // Non-null: the pattern has one capture group, set whenever it matches.
    const record = history.get(match[1]!, scope);
    if (!record) {
      sendJson(response, 404, { error: "Conversion not found." });
      return;
    }
    sendJson(response, 200, { record, chain: history.chainFor(record.id, scope) });
    return;
  }

  sendJson(response, 404, { error: "Not found." });
}

function requireAuth(request: http.IncomingMessage, store: AuthStore, allowedRoles: string[] | null = null): PublicUser {
  const token = getCookie(request, SESSION_COOKIE);
  const user = store.getSession(token);
  if (!user) {
    const error: StatusError = new Error("Authentication required.");
    error.statusCode = 401;
    throw error;
  }
  if (allowedRoles && !allowedRoles.includes(user.role)) {
    const error: StatusError = new Error("You do not have permission to access this resource.");
    error.statusCode = 403;
    throw error;
  }
  return user;
}

function readJsonBody(request: http.IncomingMessage): Promise<JsonBody> {
  return new Promise<JsonBody>((resolve, reject) => {
    let body = "";
    let tooLarge = false;

    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      if (tooLarge) {
        return;
      }
      body += chunk;
      if (Buffer.byteLength(body) > 16384) {
        tooLarge = true;
        const error: StatusError = new Error("Request body is too large.");
        error.statusCode = 413;
        reject(error);
        request.resume();
      }
    });
    request.on("end", () => {
      if (tooLarge) {
        return;
      }
      try {
        const value = JSON.parse(body || "{}");
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Request body must be a JSON object.");
        }
        resolve(value);
      } catch {
        const error: StatusError = new Error("Request body must be a valid JSON object.");
        error.statusCode = 400;
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function getCookie(request: http.IncomingMessage, name: string): string {
  const cookies = request.headers.cookie ? request.headers.cookie.split(";") : [];
  const cookie = cookies.find((item) => item.trim().startsWith(`${name}=`));
  return cookie ? cookie.trim().slice(name.length + 1) : "";
}

function createSessionCookie(token: string): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function clearSessionCookie(response: http.ServerResponse): void {
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  response.setHeader("Set-Cookie", parts.join("; "));
}

function writeSecurityHeaders(response: http.ServerResponse): void {
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  );
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(response: http.ServerResponse, statusCode: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  response.end(body);
}

if (import.meta.main) {
  const authStore = createAuthStore(
    process.env.DAT_AUTH_FILE || path.join(root, "data", "users.json")
  );
  const auditStore = createAuditStore(
    process.env.DAT_AUDIT_FILE || path.join(root, "data", "audit.json")
  );

  const entityStore = createEntityStore(
    process.env.DAT_ENTITIES_FILE || path.join(root, "data", "entities.json")
  );

  const historyStore = createConversionHistoryStore(
    process.env.DAT_HISTORY_FILE || path.join(root, "data", "conversion-history.json")
  );

  Promise.all([
    authStore.initialize(),
    auditStore.initialize(),
    entityStore.initialize(),
    historyStore.initialize()
  ]).then(() => {
    const server = createServer(authStore, auditStore, undefined, entityStore, historyStore);
    const port = Number(process.env.PORT) || 3000;
    server.listen(port, "127.0.0.1", () => {
      console.log(`Excel to DAT Converter running at http://127.0.0.1:${port}`);
    });
  }).catch((error) => {
    console.error("Unable to initialize server storage:", error);
    process.exitCode = 1;
  });
}

