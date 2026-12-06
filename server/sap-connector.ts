/*
 * Server-side connector to the BIR API Integration project (SAPB1-EIS-API).
 *
 * The converter never calls SAP directly (Milestone 7.3). It obtains a JWT
 * with the documents.read scope via the OAuth 2.0 client-credentials grant
 * and calls the integration service over HTTPS. Credentials come only from
 * environment variables; secrets and taxpayer data are never logged.
 */
import { journalPullPlan } from "../shared/sap-journals.ts";
import { pullPlan } from "../shared/sap-withholding.ts";

const DEFAULT_SCOPE = "documents.read";
const REQUEST_TIMEOUT_MS = 60000;
const TOKEN_EXPIRY_MARGIN_MS = 60000;

type ConnectorErrorKind = "config" | "auth" | "unavailable" | "request" | "limit" | "response";

type ConnectorConfig = {
  configured: boolean;
  connectionName: string;
  errors: string[];
  // The fields below are absent when no SAP setting is present at all.
  baseUrl?: string | null;
  tokenUrl?: string | null;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  audience?: string;
  devNoAuth?: boolean;
};

type ConnectorEnv = Record<string, string | undefined>;

type SapConnectorOptions = { fetchImpl?: typeof fetch; now?: () => number };

// Same shape pullPlan returns when planning succeeds.
type PullPlanOk = Extract<ReturnType<typeof pullPlan>, { sources: string[] }>;

// Parsed JSON from the integration service. Shapes are checked in
// pullWithholding before use; leaf values stay unknown.
type SapCodesResponse = { codes: unknown[]; companyDB?: string };
type JournalTaxCodesResponse = { taxCodes: unknown[]; companyDB?: string };
type JournalBranchesResponse = { branches: unknown[]; companyDB?: string };
type SapListingResponse = {
  source: string;
  objectType?: unknown;
  direction?: unknown;
  from?: unknown;
  to?: unknown;
  scannedCount?: unknown;
  documentCount?: unknown;
  companyDB?: string;
  documents: unknown[];
};

class ConnectorError extends Error {
  kind: ConnectorErrorKind;
  statusCode: number;

  constructor(kind: ConnectorErrorKind, message: string, statusCode = 502) {
    super(message);
    this.name = "ConnectorError";
    this.kind = kind;
    this.statusCode = statusCode;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parseHttpsUrl(
  value: unknown,
  label: string,
  errors: string[],
  { allowLoopbackHttp = false }: { allowLoopbackHttp?: boolean } = {}
): URL | null {
  const raw = String(value ?? "").trim();
  if (!raw) {
    errors.push(`${label} is not set.`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    errors.push(`${label} is not a valid URL.`);
    return null;
  }
  const loopbackHttp = allowLoopbackHttp && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) {
    errors.push(`${label} must use HTTPS.`);
    return null;
  }
  if (url.search || url.hash || url.username || url.password) {
    errors.push(`${label} must not contain a query, fragment or credentials.`);
    return null;
  }
  return url;
}

/**
 * Reads connector settings from environment variables.
 *
 *   SAP_BIR_API_BASE_URL       https://host/  (BIR API Integration service)
 *   SAP_BIR_API_TOKEN_URL      https://idp/oauth2/token
 *   SAP_BIR_API_CLIENT_ID      OAuth client id
 *   SAP_BIR_API_CLIENT_SECRET  OAuth client secret
 *   SAP_BIR_API_SCOPE          optional, default "documents.read"
 *   SAP_BIR_API_AUDIENCE       optional, sent when the identity provider needs it
 *   SAP_BIR_API_CONNECTION     optional BU label shown to operators
 *   SAP_BIR_API_DEV_NO_AUTH=1  testing only: skips the token request (no client
 *                              id/secret) for a service that does not yet
 *                              validate tokens; refused when NODE_ENV=production
 */
function loadConnectorConfig(env: ConnectorEnv = process.env): ConnectorConfig {
  const errors: string[] = [];
  const anySet = ["SAP_BIR_API_BASE_URL", "SAP_BIR_API_TOKEN_URL", "SAP_BIR_API_CLIENT_ID"]
    .some((key) => String(env[key] ?? "").trim());
  const connectionName = String(env.SAP_BIR_API_CONNECTION ?? "").trim().slice(0, 80) || "SAP Business One";

  if (!anySet) {
    return { configured: false, connectionName, errors: ["The SAP Business One connection is not configured."] };
  }

  const devNoAuth = String(env.SAP_BIR_API_DEV_NO_AUTH ?? "") === "1";
  // A Development-mode EIS API listens on http://localhost only; plain HTTP is
  // accepted for that loopback case and nowhere else.
  const baseUrl = parseHttpsUrl(env.SAP_BIR_API_BASE_URL, "SAP_BIR_API_BASE_URL", errors, { allowLoopbackHttp: devNoAuth });
  // Testing against a pre-production API that does not yet validate tokens:
  // the client id and secret are skipped. Never allowed in production.
  if (devNoAuth && env.NODE_ENV === "production") {
    errors.push("SAP_BIR_API_DEV_NO_AUTH is not allowed when NODE_ENV=production.");
  }

  let tokenUrl: URL | null = null;
  const clientId = String(env.SAP_BIR_API_CLIENT_ID ?? "").trim();
  const clientSecret = String(env.SAP_BIR_API_CLIENT_SECRET ?? "");
  if (!devNoAuth) {
    tokenUrl = parseHttpsUrl(env.SAP_BIR_API_TOKEN_URL, "SAP_BIR_API_TOKEN_URL", errors);
    if (!clientId) errors.push("SAP_BIR_API_CLIENT_ID is not set.");
    if (!clientSecret) errors.push("SAP_BIR_API_CLIENT_SECRET is not set.");
  }

  return {
    configured: errors.length === 0,
    connectionName,
    errors,
    baseUrl: baseUrl ? baseUrl.href.replace(/\/?$/, "/") : null,
    tokenUrl: tokenUrl ? tokenUrl.href : null,
    clientId,
    clientSecret,
    scope: String(env.SAP_BIR_API_SCOPE ?? "").trim() || DEFAULT_SCOPE,
    audience: String(env.SAP_BIR_API_AUDIENCE ?? "").trim(),
    devNoAuth
  };
}

function createSapConnector(config: ConnectorConfig, { fetchImpl = globalThis.fetch, now = Date.now }: SapConnectorOptions = {}) {
  let cachedToken: { value: string; expiresAt: number } | null = null;

  function assertConfigured() {
    if (!config || !config.configured) {
      throw new ConnectorError(
        "config",
        "The SAP Business One connection is not configured. Ask an administrator to set the SAP_BIR_API_* settings.",
        503
      );
    }
  }

  async function send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      const timedOut = (error as Error | undefined)?.name === "TimeoutError" || (error as Error | undefined)?.name === "AbortError";
      throw new ConnectorError(
        "unavailable",
        timedOut
          ? "The BIR API Integration service did not respond in time."
          : "The BIR API Integration service could not be reached.",
        timedOut ? 504 : 502
      );
    }
  }

  let pendingToken: Promise<string | null> | null = null;

  // Concurrent callers share one token request.
  function getToken(forceRefresh = false): Promise<string | null> {
    if (config.devNoAuth) return Promise.resolve(null);
    if (!forceRefresh && cachedToken && cachedToken.expiresAt > now()) {
      return Promise.resolve(cachedToken.value);
    }
    if (!pendingToken) {
      pendingToken = requestToken().finally(() => {
        pendingToken = null;
      });
    }
    return pendingToken;
  }

  async function requestToken(): Promise<string> {
    // Non-null (clientId, clientSecret, scope, tokenUrl): requestToken only runs
    // when devNoAuth is off, and a configured, non-devNoAuth config always has them.
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: config.clientId!,
      client_secret: config.clientSecret!,
      scope: config.scope!
    });
    if (config.audience) form.set("audience", config.audience);

    const response = await send(config.tokenUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString()
    });
    if (!response.ok) {
      throw new ConnectorError(
        "auth",
        `The identity provider refused the converter's credentials (HTTP ${response.status}). Check the SAP_BIR_API client settings.`,
        502
      );
    }
    let body: any;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!body || typeof body.access_token !== "string" || !body.access_token) {
      throw new ConnectorError("auth", "The identity provider returned no access token.", 502);
    }
    const lifetimeMs = Number.isFinite(Number(body.expires_in)) ? Number(body.expires_in) * 1000 : 300000;
    cachedToken = {
      value: body.access_token,
      expiresAt: now() + Math.max(0, lifetimeMs - TOKEN_EXPIRY_MARGIN_MS)
    };
    return cachedToken.value;
  }

  // Returns parsed JSON, untyped on purpose; callers check the shape.
  async function getJson(pathAndQuery: string): Promise<any> {
    assertConfigured();
    // Non-null: assertConfigured() guarantees a configured config, which has a base URL.
    const url = new URL(pathAndQuery, config.baseUrl!).href;

    for (let attempt = 1; ; attempt += 1) {
      const token = await getToken(attempt > 1);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await send(url, { method: "GET", headers });

      if (response.status === 401 && attempt === 1 && !config.devNoAuth) {
        cachedToken = null;
        continue;
      }
      if (response.ok) {
        try {
          return await response.json();
        } catch {
          throw new ConnectorError("response", "The BIR API Integration service returned an invalid JSON response.", 502);
        }
      }

      let problem: any = null;
      try {
        problem = await response.json();
      } catch {
        problem = null;
      }
      const detail = typeof problem?.detail === "string" ? ` ${problem.detail.slice(0, 300)}` : "";
      if (response.status === 401 || response.status === 403) {
        throw new ConnectorError(
          "auth",
          `The BIR API Integration service rejected the converter's access (HTTP ${response.status}). The token needs the ${config.scope} scope.`,
          502
        );
      }
      if (response.status === 422) {
        throw new ConnectorError("limit", `The SAP result is too large.${detail}`, 422);
      }
      if (response.status === 400) {
        throw new ConnectorError("request", `The BIR API Integration service rejected the request.${detail}`, 400);
      }
      throw new ConnectorError(
        "unavailable",
        `The BIR API Integration service or SAP Service Layer is unavailable (HTTP ${response.status}).`,
        502
      );
    }
  }

  function listDocuments(source: string, from: string, to: string): Promise<SapListingResponse> {
    const query = new URLSearchParams({ source, from, to });
    return getJson(`api/v2/withholding-tax/documents?${query}`);
  }

  function listCodes(): Promise<SapCodesResponse> {
    return getJson("api/v2/withholding-tax/codes");
  }

  /**
   * Pulls every SAP source needed for one report and period. Any failure
   * rejects the whole pull, so no partial data is ever returned.
   */
  async function pullWithholding({ reportType, period }: { reportType?: string; period?: unknown }) {
    assertConfigured();
    // Cast: pullPlan returns a failure shape ({ errors } only) solely when errors is non-empty, which is handled just below.
    const plan = pullPlan(reportType, period) as PullPlanOk;
    if (plan.errors.length) {
      throw new ConnectorError("request", plan.errors.join(" "), 400);
    }

    const [codes, ...listings] = await Promise.all([
      listCodes(),
      ...plan.sources.map((source) => listDocuments(source, plan.from, plan.to))
    ]);

    if (!codes || !Array.isArray(codes.codes)) {
      throw new ConnectorError("response", "The withholding tax code list has an unexpected format.", 502);
    }
    listings.forEach((listing, index) => {
      if (!listing || listing.source !== plan.sources[index] || !Array.isArray(listing.documents)) {
        throw new ConnectorError("response", `The ${plan.sources[index]} listing has an unexpected format.`, 502);
      }
    });

    return {
      kind: "withholding" as const,
      connection: { name: config.connectionName, companyDB: listings[0]?.companyDB || codes.companyDB || "" },
      reportType,
      period,
      from: plan.from,
      to: plan.to,
      pulledAtUtc: new Date(now()).toISOString(),
      codes: codes.codes,
      listings: listings.map((listing) => ({
        source: listing.source,
        objectType: listing.objectType,
        direction: listing.direction,
        from: listing.from,
        to: listing.to,
        scannedCount: listing.scannedCount,
        documentCount: listing.documentCount,
        documents: listing.documents
      }))
    };
  }

  function listJournalDocuments(source: string, from: string, to: string, branch: number | null): Promise<SapListingResponse> {
    const query = new URLSearchParams({ source, from, to });
    if (branch !== null) query.set("branch", String(branch));
    return getJson(`api/v2/journals/documents?${query}`);
  }

  function listJournalBranches(): Promise<JournalBranchesResponse> {
    return getJson("api/v2/journals/branches");
  }

  function listJournalTaxCodes(): Promise<JournalTaxCodesResponse> {
    return getJson("api/v2/journals/tax-codes");
  }

  /**
   * Pulls the invoices of one month and SAP branch for SJ/PJ, plus the VAT
   * group list. Any failure rejects the whole pull, so no partial data is returned.
   */
  async function pullJournal({ reportType, period, sapBranch }: { reportType?: string; period?: unknown; sapBranch?: unknown }) {
    assertConfigured();
    // Cast: journalPullPlan returns the failure shape ({ errors } only) solely when errors is non-empty, handled just below.
    const plan = journalPullPlan(reportType, period, sapBranch) as Extract<ReturnType<typeof journalPullPlan>, { sources: string[] }>;
    if (plan.errors.length) {
      throw new ConnectorError("request", plan.errors.join(" "), 400);
    }

    const [taxCodes, ...listings] = await Promise.all([
      listJournalTaxCodes(),
      ...plan.sources.map((source) => listJournalDocuments(source, plan.from, plan.to, plan.branch))
    ]);

    if (!taxCodes || !Array.isArray(taxCodes.taxCodes)) {
      throw new ConnectorError("response", "The VAT group list has an unexpected format.", 502);
    }
    listings.forEach((listing, index) => {
      if (!listing || listing.source !== plan.sources[index] || !Array.isArray(listing.documents)) {
        throw new ConnectorError("response", `The ${plan.sources[index]} listing has an unexpected format.`, 502);
      }
    });

    return {
      kind: "journal" as const,
      connection: { name: config.connectionName, companyDB: listings[0]?.companyDB || taxCodes.companyDB || "" },
      reportType: plan.reportType,
      period: plan.period,
      branch: plan.branch,
      from: plan.from,
      to: plan.to,
      pulledAtUtc: new Date(now()).toISOString(),
      taxCodes: taxCodes.taxCodes,
      listings: listings.map((listing) => ({
        source: listing.source,
        objectType: listing.objectType,
        direction: listing.direction,
        from: listing.from,
        to: listing.to,
        scannedCount: listing.scannedCount,
        documentCount: listing.documentCount,
        documents: listing.documents
      }))
    };
  }

  return { getToken, listCodes, listDocuments, pullWithholding, listJournalDocuments, listJournalBranches, listJournalTaxCodes, pullJournal };
}

export { ConnectorError, createSapConnector, loadConnectorConfig };
export type { ConnectorConfig, ConnectorEnv, SapConnectorOptions, ConnectorErrorKind, SapConnector };

// The object createSapConnector returns.
type SapConnector = ReturnType<typeof createSapConnector>;
