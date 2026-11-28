// Conversion History screen (Milestones Phase 8.2). Read-only: records can be
// filtered, inspected, verified against a DAT file and exported, never edited.
import { DatAuth } from "./auth-client.js";
import * as DatUiHelpers from "../shared/ui-helpers.js";

// Runs once at load. Without the history view there is nothing to wire up and
// refresh() does nothing (the old global was simply left undefined).
function setupHistory() {
  const view = document.getElementById("history-view");
  if (!view) return { refresh() {} };

  const scopeText = document.getElementById("history-scope");
  const integrityBox = document.getElementById("history-integrity");
  const verifyInput = document.getElementById("history-verify-file");
  const verifyResult = document.getElementById("history-verify-result");
  const filtersForm = document.getElementById("history-filters");
  const resetButton = document.getElementById("history-reset");
  const refreshButton = document.getElementById("history-refresh");
  const csvButton = document.getElementById("history-export-csv");
  const printButton = document.getElementById("history-print");
  const userField = document.getElementById("history-user-field");
  const userSelect = document.getElementById("history-user");
  const tableBody = document.getElementById("history-table-body");
  const tableCaption = document.getElementById("history-count");
  const detail = document.getElementById("history-detail");
  const detailTitle = document.getElementById("history-detail-title");
  const detailFacts = document.getElementById("history-detail-facts");
  const detailChain = document.getElementById("history-detail-chain");
  const detailClose = document.getElementById("history-detail-close");
  const printArea = document.getElementById("reconciliation-print");

  const filterInputs = {
    from: document.getElementById("history-from"),
    to: document.getElementById("history-to"),
    reportType: document.getElementById("history-form"),
    period: document.getElementById("history-period"),
    userId: userSelect,
    sourceMode: document.getElementById("history-source"),
    outcome: document.getElementById("history-outcome")
  };

  const SOURCE_LABELS = {
    "data-only": "Excel · Data only",
    "bir-report": "Excel · BIR report layout",
    "sql-json": "SQL→JSON",
    "sap-pull": "SAP Business One"
  };
  const REASON_LABELS = {
    PREFLIGHT_VALIDATION: "Pre-flight validation errors",
    SOURCE_BLOCKED: "Source could not be used",
    CONVERSION_ERROR: "Conversion errors",
    RECONCILIATION_MISMATCH: "Reconciliation mismatch"
  };
  const COLUMN_COUNT = 9;

  let records = [];
  let knownUsers = new Map();
  let loading = false;

  function currentUser() {
    return DatAuth && DatAuth.getCurrentUser ? DatAuth.getCurrentUser() : null;
  }

  function seesAll() {
    const user = currentUser();
    return Boolean(user && (user.role === "admin" || user.role === "auditor"));
  }

  function formatDateTime(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? String(iso || "") : date.toLocaleString();
  }

  function formatPeriod(value) {
    const match = /^(\d{4})-(\d{2})$/.exec(value || "");
    return match ? `${match[2]}/${match[1]}` : value || "";
  }

  function outcomeBadge(record) {
    const badge = document.createElement("span");
    const tone = record.outcome === "SUCCESS" ? "active" : record.outcome === "BLOCKED" ? "blocked" : "disabled";
    badge.className = `badge-status ${tone}`;
    badge.textContent = record.outcome;
    return badge;
  }

  function messageRow(text) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = COLUMN_COUNT;
    cell.className = "empty-state";
    cell.textContent = text;
    row.append(cell);
    return row;
  }

  function queryString() {
    const params = new URLSearchParams({ limit: "1000" });
    for (const [key, input] of Object.entries(filterInputs)) {
      if (key === "userId" && !seesAll()) continue;
      if (input.value) params.set(key, input.value);
    }
    return params.toString();
  }

  async function load() {
    if (loading) return;
    loading = true;
    const all = seesAll();
    userField.classList.toggle("hidden", !all);
    scopeText.textContent = all
      ? "Every DAT conversion attempt by all users, with file fingerprints, record counts and control totals. Records cannot be edited or deleted."
      : "Your DAT conversion attempts, with file fingerprints, record counts and control totals. Records cannot be edited or deleted.";
    tableBody.replaceChildren(messageRow("Loading conversion history..."));
    try {
      const response = await fetch(`/api/conversions?${queryString()}`, { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Could not load the conversion history.");
      records = Array.isArray(body.records) ? body.records : [];
      rememberUsers(records);
      renderTable();
    } catch (error) {
      records = [];
      tableBody.replaceChildren(messageRow(error.message || "Unable to load the conversion history."));
    } finally {
      loading = false;
    }
    if (all) loadIntegrity();
  }

  function rememberUsers(list) {
    for (const record of list) {
      if (record.userId && !knownUsers.has(record.userId)) {
        knownUsers.set(record.userId, record.userEmail || record.userId);
      }
    }
    const selected = userSelect.value;
    const options = [...knownUsers.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    userSelect.replaceChildren(new Option("All users", ""));
    for (const [id, label] of options) userSelect.append(new Option(label, id));
    userSelect.value = selected;
  }

  function renderTable() {
    tableCaption.textContent = `${records.length} conversion record(s)`;
    if (!records.length) {
      tableBody.replaceChildren(messageRow("No conversions match these filters."));
      return;
    }
    const rows = records.map((record) => {
      const row = document.createElement("tr");
      const cells = [
        formatDateTime(record.timestamp),
        record.docControlNo || "—",
        record.reportType,
        formatPeriod(record.period),
        SOURCE_LABELS[record.sourceMode] || record.sourceMode,
        record.userEmail || "—",
        record.recordCounts
          ? `${record.recordCounts.validRecords} valid / ${record.recordCounts.totalRows} rows`
          : "—"
      ];
      for (const value of cells) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
      const outcomeCell = document.createElement("td");
      outcomeCell.append(outcomeBadge(record));
      if (record.supersededBy) {
        const pill = document.createElement("span");
        pill.className = "pill history-superseded";
        pill.textContent = "Superseded";
        outcomeCell.append(" ", pill);
      }
      const actionCell = document.createElement("td");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary-button compact-btn";
      button.textContent = "Details";
      button.setAttribute("aria-label", `Details for conversion ${record.docControlNo || formatDateTime(record.timestamp)}`);
      button.addEventListener("click", () => showDetail(record.id));
      actionCell.append(button);
      row.append(outcomeCell, actionCell);
      return row;
    });
    tableBody.replaceChildren(...rows);
  }

  async function loadIntegrity() {
    try {
      const response = await fetch("/api/conversions/integrity", { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error();
      const { chain, auditReconciliation: audit } = await response.json();
      const problems = [];
      if (!chain.ok) {
        problems.push(`The history hash chain is broken at record ${chain.brokenAt} (${chain.checked} record(s) verified before it). A stored record was edited or removed.`);
      }
      if (audit.auditWithoutHistory.length) {
        problems.push(`${audit.auditWithoutHistory.length} CONVERSION audit entr(ies) have no history record.`);
      }
      if (audit.historyWithoutAudit.length) {
        problems.push(`${audit.historyWithoutAudit.length} history record(s) have no CONVERSION audit entry.`);
      }
      if (audit.duplicateAudit.length) {
        problems.push(`${audit.duplicateAudit.length} history record(s) have more than one audit entry.`);
      }
      integrityBox.className = problems.length ? "history-integrity error-message" : "history-integrity info-message";
      integrityBox.textContent = problems.length
        ? `Integrity check failed.\n${problems.join("\n")}`
        : `Integrity check passed: ${chain.checked} history record(s) verified against the hash chain and reconciled with the audit log` +
          (audit.legacyAuditEntries ? ` (${audit.legacyAuditEntries} older audit entr(ies) predate the history).` : ".");
    } catch {
      integrityBox.className = "history-integrity error-message";
      integrityBox.textContent = "The integrity check could not be run.";
    }
  }

  function fact(label, value) {
    const wrap = document.createElement("div");
    const term = document.createElement("dt");
    const desc = document.createElement("dd");
    term.textContent = label;
    desc.textContent = value === null || value === undefined || value === "" ? "—" : String(value);
    wrap.append(term, desc);
    return wrap;
  }

  function yesNo(value) {
    return value === true ? "Yes" : value === false ? "No" : "Not applicable";
  }

  function sourceFacts(source) {
    if (!source) return [];
    if (source.kind === "SAP_PULL") {
      return [
        ["SAP connection", source.connectionName],
        ["SAP date range", source.dateRange ? `${source.dateRange.from} to ${source.dateRange.to}` : ""],
        ["SAP documents included", source.documentCount],
        ["DocEntry list SHA-256", source.docEntryListSha256]
      ];
    }
    if (source.kind === "SQL_JSON") {
      return [["Payload SHA-256", source.payloadSha256]];
    }
    return [["Worksheet", source.worksheetName], ["Workbook SHA-256", source.workbookSha256]];
  }

  async function showDetail(id) {
    try {
      const response = await fetch(`/api/conversions/${encodeURIComponent(id)}`, { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Could not load this conversion.");
      renderDetail(body.record, body.chain || []);
    } catch (error) {
      verifyResult.className = "error-message";
      verifyResult.textContent = error.message;
    }
  }

  function renderDetail(record, chain) {
    detailTitle.textContent = `${record.reportType} · ${formatPeriod(record.period)} · ${record.docControlNo || record.outcome}`;
    const totals = record.controlTotals
      ? Object.entries(record.controlTotals).map(([key, value]) => `${key.replace(/_/g, " ")}: ${value}`).join(", ")
      : "";
    const rec = record.reconciliation;
    const dat = record.datFile;
    const facts = [
      ["Conversion ID", record.id],
      ["Doc Control No.", record.docControlNo],
      ["Date & time", formatDateTime(record.timestamp)],
      ["User", record.userEmail],
      ["Role", record.userRole],
      ["Form or report", record.reportType],
      ["Return period", formatPeriod(record.period)],
      ["Source mode", SOURCE_LABELS[record.sourceMode] || record.sourceMode],
      ["Outcome", record.outcome],
      ["Reason", REASON_LABELS[record.reasonCategory] || record.reasonCategory],
      ["Source rows", record.recordCounts && record.recordCounts.totalRows],
      ["Valid records", record.recordCounts && record.recordCounts.validRecords],
      ["Errors", record.recordCounts && record.recordCounts.errorCount],
      ["Control totals", totals],
      ["Source records (non-blank)", rec && rec.sourceRecords],
      ["DAT detail records", rec && rec.datDetailRecords],
      ["Source = DAT records", rec ? yesNo(rec.recordsMatch) : ""],
      ["Grand Total reconciled", rec ? yesNo(rec.grandTotalMatches) : ""],
      ["SAP documents reconciled", rec ? yesNo(rec.sapDocumentsMatch) : ""],
      ["DAT SHA-256", dat && dat.sha256],
      ["DAT size", dat ? `${dat.bytes.toLocaleString()} bytes` : ""],
      ["DAT lines", dat && dat.recordCount],
      ["Line endings", dat && dat.lineEndings],
      ...sourceFacts(record.source),
      ["Record hash", record.hash]
    ];
    detailFacts.replaceChildren(...facts.map(([label, value]) => fact(label, value)));

    if (chain.length > 1) {
      detailChain.replaceChildren(...chain.map((item) => {
        const li = document.createElement("li");
        const label = `${item.docControlNo || item.id} · ${formatDateTime(item.timestamp)} · ${item.userEmail || ""}`;
        if (item.id === record.id) {
          const strong = document.createElement("strong");
          strong.textContent = `${label} (this conversion)`;
          li.append(strong);
        } else {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "link-button";
          button.textContent = label;
          button.addEventListener("click", () => showDetail(item.id));
          li.append(button);
        }
        if (item.supersededBy) li.append(" — superseded");
        return li;
      }));
    } else {
      const li = document.createElement("li");
      li.textContent = record.outcome === "SUCCESS"
        ? "No other successful conversion for this withholding agent, form and period."
        : "Only successful conversions take part in supersession.";
      detailChain.replaceChildren(li);
    }
    detail.classList.remove("hidden");
    detail.focus();
  }

  async function verifyDatFile(file) {
    verifyResult.className = "info-message";
    verifyResult.textContent = `Computing the SHA-256 hash of ${file.name}...`;
    try {
      if (!window.crypto || !window.crypto.subtle) {
        throw new Error("This browser cannot compute SHA-256 hashes. Use a current browser over HTTPS or localhost.");
      }
      // The file is hashed in the browser; it is never uploaded.
      const digest = await window.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const response = await fetch(`/api/conversions/verify?sha256=${hash}`, { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "The DAT file could not be verified.");
      const matches = body.matches || [];
      if (!matches.length) {
        verifyResult.className = "error-message";
        verifyResult.textContent = `No matching conversion found.\n${file.name} · SHA-256 ${hash}\nThe file was not produced by a recorded conversion${seesAll() ? "" : " of yours"}, or it was changed after download.`;
        return;
      }
      const match = matches[0];
      verifyResult.className = "info-message";
      verifyResult.textContent = `Match found: ${file.name} was produced by conversion ${match.docControlNo || match.id} ` +
        `(${match.reportType}, ${formatPeriod(match.period)}) on ${formatDateTime(match.timestamp)} by ${match.userEmail || "an unknown user"}.` +
        (match.supersededBy ? "\nThis conversion was later superseded by a newer one." : "") +
        `\nSHA-256 ${hash}`;
      renderDetail(match, []);
      showDetail(match.id);
    } catch (error) {
      verifyResult.className = "error-message";
      verifyResult.textContent = error.message;
    } finally {
      verifyInput.value = "";
    }
  }

  // Spreadsheet formula-injection guard: text cells that start with = + - @
  // (or a tab/CR) are prefixed with an apostrophe. Plain numbers are unchanged.
  function csvSafe(value) {
    const text = value === null || value === undefined ? "" : String(value);
    if (/^-?\d+(\.\d+)?$/.test(text)) return text;
    return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  }

  function exportRows() {
    const header = [
      "Conversion ID", "Doc Control No.", "Timestamp (UTC)", "User", "Role", "Form or report", "Return period",
      "Source mode", "Outcome", "Reason", "Source rows", "Valid records", "Errors", "Control totals",
      "Source records", "DAT detail records", "Records match", "Grand Total reconciled", "SAP documents reconciled",
      "DAT SHA-256", "DAT bytes", "DAT lines", "Line endings", "Source kind", "Source SHA-256", "Worksheet",
      "SAP connection", "SAP date range", "Supersedes", "Superseded by", "Record hash"
    ];
    const rows = records.map((r) => {
      const rec = r.reconciliation || {};
      const dat = r.datFile || {};
      const src = r.source || {};
      return [
        r.id, r.docControlNo, r.timestamp, r.userEmail, r.userRole, r.reportType, r.period,
        r.sourceMode, r.outcome, r.reasonCategory,
        r.recordCounts && r.recordCounts.totalRows, r.recordCounts && r.recordCounts.validRecords,
        r.recordCounts && r.recordCounts.errorCount,
        r.controlTotals ? Object.entries(r.controlTotals).map(([k, v]) => `${k}=${v}`).join("; ") : "",
        rec.sourceRecords, rec.datDetailRecords, rec.recordsMatch, rec.grandTotalMatches, rec.sapDocumentsMatch,
        dat.sha256, dat.bytes, dat.recordCount, dat.lineEndings,
        src.kind, src.workbookSha256 || src.payloadSha256 || src.docEntryListSha256, src.worksheetName,
        src.connectionName, src.dateRange ? `${src.dateRange.from}..${src.dateRange.to}` : "",
        r.supersedes, r.supersededBy, r.hash
      ].map(csvSafe);
    });
    return [header, ...rows];
  }

  function exportCsv() {
    if (!records.length) return;
    const csv = DatUiHelpers.toCsv(exportRows());
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `conversion-history-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function printHistory() {
    if (!records.length) return;
    printArea.replaceChildren();
    const title = document.createElement("h1");
    title.textContent = "DAT Conversion History";
    const subtitle = document.createElement("p");
    const applied = Object.entries(filterInputs)
      .filter(([, input]) => input.value)
      .map(([key, input]) => `${key}=${input.tagName === "SELECT" ? input.selectedOptions[0].textContent : input.value}`);
    subtitle.textContent = `Printed ${new Date().toLocaleString()} · ${records.length} record(s)` +
      (applied.length ? ` · Filters: ${applied.join(", ")}` : "") +
      " · Metadata, counts and file fingerprints only; no payee data.";
    const table = document.createElement("table");
    table.className = "history-print-table";
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["Date & time", "Doc Control No.", "Form", "Period", "Source", "User", "Rows", "DAT records", "Outcome", "DAT SHA-256"]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement("tbody");
    for (const r of records) {
      const row = document.createElement("tr");
      const values = [
        formatDateTime(r.timestamp), r.docControlNo || "", r.reportType, formatPeriod(r.period),
        SOURCE_LABELS[r.sourceMode] || r.sourceMode, r.userEmail || "",
        r.recordCounts ? r.recordCounts.totalRows : "",
        r.reconciliation ? r.reconciliation.datDetailRecords : "",
        r.outcome + (r.reasonCategory ? ` (${REASON_LABELS[r.reasonCategory] || r.reasonCategory})` : "") + (r.supersededBy ? " · superseded" : ""),
        r.datFile ? r.datFile.sha256 : ""
      ];
      for (const value of values) {
        const td = document.createElement("td");
        td.textContent = String(value);
        row.append(td);
      }
      body.append(row);
    }
    table.append(head, body);
    printArea.append(title, subtitle, table);
    document.body.classList.add("printing-summary");
    window.addEventListener("afterprint", () => {
      document.body.classList.remove("printing-summary");
    }, { once: true });
    window.print();
  }

  filtersForm.addEventListener("submit", (event) => {
    event.preventDefault();
    load();
  });
  resetButton.addEventListener("click", () => {
    for (const input of Object.values(filterInputs)) input.value = "";
    load();
  });
  refreshButton.addEventListener("click", load);
  csvButton.addEventListener("click", exportCsv);
  printButton.addEventListener("click", printHistory);
  detailClose.addEventListener("click", () => detail.classList.add("hidden"));
  verifyInput.addEventListener("change", () => {
    const [file] = verifyInput.files;
    if (file) verifyDatFile(file);
  });

  document.addEventListener("dat:view-change", (event) => {
    if (event.detail && event.detail.targetId === "history-view") {
      detail.classList.add("hidden");
      verifyResult.className = "hidden";
      load();
    }
  });

  return {
    refresh() {
      if (!view.classList.contains("hidden")) load();
    }
  };
}

// Replaces the former global DatHistory object.
export const DatHistory = setupHistory();
