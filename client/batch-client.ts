// Batch Conversion screen (Milestones Phase 4). One return period and one
// withholding agent for the whole batch; every worksheet of every added
// workbook is a row with its own form. Each DAT file is released only after
// its conversion-history record is saved (Phase 8.1).
import { DatAuth } from "./auth-client.ts";
import { requireElement } from "./dom.ts";
import { parseControlTotals, postConversion, sha256Hex } from "./conversion-api.ts";
import { downloadTemplate } from "./template-download.ts";
import * as DatBatch from "../shared/batch.ts";
import * as Autofill from "../shared/agent-autofill.ts";
import * as DatUiHelpers from "../shared/ui-helpers.ts";
import { TEMPLATE_REPORT_TYPES } from "../shared/templates.ts";
import type { AgentInfo, Cell } from "../shared/types.ts";

type JobState = "skipped" | "waiting" | "ready" | "errors" | "converting" | "converted" | "failed";

type Job = {
  id: string;
  fileName: string;
  workbookBytes: ArrayBuffer | null;
  sheetName: string;
  source: DatBatch.DataOnlySource;
  reportType: string;
  /** Set for skipped sheets and unreadable workbooks; such rows never convert. */
  fixedError: string | null;
  skipped: boolean;
  state: JobState;
  errors: string[];
  evaluation: DatBatch.JobEvaluation | null;
  /** Period and agent the evaluation used; the history record is built from these, not the live inputs. */
  settings: { period: string; agent: AgentInfo } | null;
  failureRecorded: boolean;
  download: { url: string; filename: string; controlNo: string | null } | null;
};

const MAX_BYTES = 25 * 1024 * 1024;

function setupBatch() {
  const view = document.getElementById("batch-view");
  if (!view) return;

  const periodInput = requireElement<HTMLInputElement>("#batch-period");
  const agentInputs: Record<string, HTMLInputElement> = {
    tin: requireElement<HTMLInputElement>("#batch-agent-tin"),
    branch: requireElement<HTMLInputElement>("#batch-agent-branch"),
    rdo: requireElement<HTMLInputElement>("#batch-agent-rdo"),
    name: requireElement<HTMLInputElement>("#batch-agent-name")
  };
  const slspInputs = {
    tradeName: requireElement<HTMLInputElement>("#batch-agent-trade-name"),
    address1: requireElement<HTMLInputElement>("#batch-agent-address1"),
    address2: requireElement<HTMLInputElement>("#batch-agent-address2")
  };
  const defaultForm = requireElement<HTMLSelectElement>("#batch-default-form");
  const settingsError = requireElement("#batch-settings-error");
  const fileInput = requireElement<HTMLInputElement>("#batch-files");
  const convertAllButton = requireElement<HTMLButtonElement>("#batch-convert-all");
  const clearButton = requireElement<HTMLButtonElement>("#batch-clear");
  const templateForm = requireElement<HTMLSelectElement>("#batch-template-form");
  const templateButton = requireElement<HTMLButtonElement>("#batch-template-download");
  const summary = requireElement("#batch-summary");
  const tableBody = requireElement<HTMLTableSectionElement>("#batch-table-body");

  // Form names come from the wizard's form cards, so both screens agree.
  const formNames = new Map<string, string>();
  for (const choice of document.querySelectorAll<HTMLInputElement>('input[name="report-type-choice"]')) {
    const name = choice.closest(".report-option")?.querySelector("strong")?.textContent?.trim() ?? "";
    formNames.set(choice.value, name);
  }
  function formOptions(select: HTMLSelectElement, selected: string, types: readonly string[] = DatBatch.BATCH_REPORT_TYPES) {
    select.replaceChildren(...types.map((type) => {
      const option = document.createElement("option");
      option.value = type;
      option.textContent = formNames.get(type) ? `${type} · ${formNames.get(type)}` : type;
      option.selected = type === selected;
      return option;
    }));
  }
  formOptions(defaultForm, "1601EQ");
  formOptions(templateForm, "1601EQ", TEMPLATE_REPORT_TYPES);

  let jobs: Job[] = [];
  let nextId = 1;
  let busy = false;

  function currentAgent(): AgentInfo {
    const agent = {} as AgentInfo;
    for (const key of Autofill.FIELD_KEYS) agent[key] = Autofill.toSubmitValue(key, agentInputs[key]!.value);
    // SLSP header only: trade name and address lines.
    for (const [key, input] of Object.entries(slspInputs)) agent[key as keyof typeof slspInputs] = input.value;
    return agent;
  }

  function settingsProblems(): string[] {
    const problems: string[] = [];
    if (!periodInput.value) problems.push("Return period: Required.");
    for (const key of Autofill.FIELD_KEYS) {
      const message = Autofill.validateField(key, agentInputs[key]!.value);
      if (message) problems.push(`${Autofill.fieldLabel(key)}: ${message}`);
    }
    return problems;
  }

  // --------------------------- Evaluation ---------------------------

  function evaluateAll() {
    const problems = settingsProblems();
    settingsError.textContent = problems.length && jobs.length
      ? `Complete the batch settings before converting:\n${problems.join("\n")}`
      : "";
    settingsError.classList.toggle("hidden", !(problems.length && jobs.length));

    const agent = currentAgent();
    for (const job of jobs) {
      if (job.state === "converted" || job.state === "converting") continue;
      job.evaluation = null;
      job.settings = null;
      job.failureRecorded = false;
      if (job.skipped || job.fixedError) {
        job.state = job.skipped ? "skipped" : "errors";
        job.errors = job.fixedError ? [job.fixedError] : [];
        continue;
      }
      if (problems.length) {
        job.state = "waiting";
        job.errors = [];
        continue;
      }
      job.settings = { period: periodInput.value, agent };
      job.evaluation = DatBatch.evaluateJob({ ...job.source, reportType: job.reportType, period: periodInput.value, agent });
      job.state = job.evaluation.status;
      job.errors = job.evaluation.errors;
    }

    // Two rows that would write the same DAT file (same form, period and
    // agent) would supersede each other; neither is converted.
    const duplicates = DatBatch.duplicateFilenameJobs(jobs
      .filter((job) => job.state === "ready" || job.state === "converted")
      .map((job) => ({ id: job.id, filename: job.download?.filename ?? job.evaluation?.result?.filename ?? null })));
    for (const job of jobs) {
      if (job.state === "ready" && duplicates.has(job.id)) {
        job.state = "errors";
        job.errors = [`Another row in this batch also produces ${job.evaluation?.result?.filename}. Change the form of one row or remove it.`];
      }
    }
    render();
  }

  // ----------------------------- Rendering -----------------------------

  const STATUS: Record<JobState, [string, string]> = {
    skipped: ["Skipped", "blocked"],
    waiting: ["Waiting for settings", "blocked"],
    ready: ["Ready", "active"],
    errors: ["Errors", "disabled"],
    converting: ["Converting…", "blocked"],
    converted: ["Converted", "active"],
    failed: ["Not released", "disabled"]
  };

  function render() {
    const counts = { ready: 0, errors: 0, skipped: 0, converted: 0 };
    for (const job of jobs) {
      if (job.state === "ready") counts.ready++;
      else if (job.state === "errors" || job.state === "failed") counts.errors++;
      else if (job.state === "skipped") counts.skipped++;
      else if (job.state === "converted") counts.converted++;
    }
    summary.textContent = jobs.length
      ? `${jobs.length} worksheet(s) · ${counts.ready} ready · ${counts.errors} with errors · ${counts.skipped} skipped · ${counts.converted} converted`
      : "No workbooks added.";
    convertAllButton.disabled = busy || !jobs.some((job) => job.state === "ready" || (job.state === "errors" && !job.fixedError && !job.failureRecorded));
    clearButton.disabled = busy || !jobs.length;
    // Files chosen while busy would be dropped by runExclusive, so no choosing while busy.
    fileInput.disabled = busy;

    if (!jobs.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 6;
      cell.className = "empty-state";
      cell.textContent = "Add one or more .xlsx workbooks. Every worksheet is listed here.";
      row.append(cell);
      tableBody.replaceChildren(row);
      return;
    }
    tableBody.replaceChildren(...jobs.map(renderJob));
  }

  function renderJob(job: Job): HTMLTableRowElement {
    const row = document.createElement("tr");
    row.dataset.jobId = job.id;

    const nameCell = document.createElement("td");
    const fileLine = document.createElement("strong");
    fileLine.textContent = job.fileName;
    const sheetLine = document.createElement("span");
    sheetLine.className = "batch-sheet";
    sheetLine.textContent = job.sheetName;
    nameCell.append(fileLine, sheetLine);

    const formCell = document.createElement("td");
    if (job.skipped || job.fixedError) {
      formCell.textContent = "—";
    } else {
      const select = document.createElement("select");
      select.setAttribute("aria-label", `Form for ${job.fileName} · ${job.sheetName}`);
      formOptions(select, job.reportType);
      select.disabled = busy || job.state === "converted" || job.state === "converting";
      select.addEventListener("change", () => {
        job.reportType = select.value;
        evaluateAll();
      });
      formCell.append(select);
    }

    const rowsCell = document.createElement("td");
    rowsCell.textContent = job.skipped || job.fixedError
      ? "—"
      : job.evaluation?.result
        ? `${job.evaluation.sourceRows} → ${job.evaluation.result.detailCount}`
        : String(DatUiHelpers.countNonBlankRows(job.source.rows));

    const statusCell = document.createElement("td");
    const badge = document.createElement("span");
    const [label, tone] = STATUS[job.state];
    badge.className = `badge-status ${tone}`;
    badge.textContent = label;
    statusCell.append(badge);

    const detailCell = document.createElement("td");
    detailCell.className = "batch-details";
    if (job.state === "skipped") {
      detailCell.textContent = "Template guide sheet. It is not converted.";
    } else if (job.state === "converted" && job.download) {
      const link = document.createElement("a");
      link.href = job.download.url;
      link.download = job.download.filename;
      link.textContent = job.download.filename;
      detailCell.append(link);
      if (job.download.controlNo) {
        const dcn = document.createElement("span");
        dcn.className = "batch-sheet";
        dcn.textContent = job.download.controlNo;
        detailCell.append(dcn);
      }
    } else if (job.state === "ready" && job.evaluation?.result) {
      detailCell.textContent = `${job.evaluation.result.filename} · ${job.evaluation.result.summary}`;
    } else if (job.errors.length) {
      const list = document.createElement("ul");
      list.className = "batch-errors";
      for (const message of job.errors.slice(0, 5)) {
        const item = document.createElement("li");
        item.textContent = message;
        list.append(item);
      }
      detailCell.append(list);
      if (job.errors.length > 5) {
        const more = document.createElement("span");
        more.className = "batch-sheet";
        more.textContent = `…and ${job.errors.length - 5} more. Open the sheet in the Converter to see every row.`;
        detailCell.append(more);
      }
    } else if (job.state === "waiting") {
      detailCell.textContent = "Enter the return period and withholding agent above.";
    }

    const actionCell = document.createElement("td");
    actionCell.className = "batch-actions";
    if (job.state === "ready") {
      const convert = document.createElement("button");
      convert.type = "button";
      convert.className = "primary-button compact-btn";
      convert.textContent = "Convert";
      convert.disabled = busy;
      convert.addEventListener("click", () => runExclusive(() => convertJob(job)));
      actionCell.append(convert);
    }
    if (job.state === "failed") {
      // The history save failed, so nothing was released. Re-check the row and repeat the
      // save-before-download flow.
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "primary-button compact-btn";
      retry.textContent = "Retry";
      retry.disabled = busy;
      retry.addEventListener("click", () => runExclusive(async () => {
        evaluateAll();
        if (job.state === "ready") await convertJob(job);
      }));
      actionCell.append(retry);
    }
    if (job.state !== "converting" && job.state !== "converted") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "text-button";
      remove.textContent = "Remove";
      remove.disabled = busy;
      remove.addEventListener("click", () => {
        jobs = jobs.filter((item) => item !== job);
        evaluateAll();
      });
      actionCell.append(remove);
    }

    row.append(nameCell, formCell, rowsCell, statusCell, detailCell, actionCell);
    return row;
  }

  // ----------------------------- Workbooks -----------------------------

  async function addFiles(files: File[]) {
    for (const file of files) {
      const base = { fileName: file.name, workbookBytes: null, source: { headers: [], rows: [], rowNumbers: [] }, reportType: defaultForm.value,
        skipped: false, state: "errors" as JobState, errors: [], evaluation: null, settings: null, failureRecorded: false, download: null };
      if (!file.name.toLowerCase().endsWith(".xlsx")) {
        jobs.push({ ...base, id: String(nextId++), sheetName: "—", fixedError: "Unsupported file type. Add an .xlsx workbook." });
        continue;
      }
      if (file.size > MAX_BYTES) {
        jobs.push({ ...base, id: String(nextId++), sheetName: "—", fixedError: "The workbook is larger than 25 MB." });
        continue;
      }
      try {
        const bytes = await file.arrayBuffer();
        const workbook = globalThis.XLSX.read(bytes, { type: "array", cellDates: true });
        if (!workbook.SheetNames.length) throw new Error("The workbook does not contain any worksheets.");
        const instructionsTitle = workbook.Sheets.Instructions?.A1?.v;
        for (const plan of DatBatch.planSheets(workbook.SheetNames)) {
          // Non-null: plan.sheetName comes from workbook.SheetNames.
          const sheet = workbook.Sheets[plan.sheetName]!;
          const matrix = plan.skipReason ? [] : globalThis.XLSX.utils.sheet_to_json<Cell[]>(sheet, {
            header: 1, raw: true, defval: "", blankrows: true
          });
          jobs.push({
            ...base,
            id: String(nextId++),
            workbookBytes: bytes,
            sheetName: plan.sheetName,
            source: DatBatch.dataOnlySource(matrix),
            reportType: DatBatch.detectForm({ sheetName: plan.sheetName, instructionsTitle, fallback: defaultForm.value }),
            fixedError: null,
            skipped: Boolean(plan.skipReason)
          });
        }
      } catch (error) {
        jobs.push({ ...base, id: String(nextId++), sheetName: "—", fixedError: `Unable to open this workbook: ${(error as Error).message}` });
      }
    }
    evaluateAll();
  }

  // ----------------------------- Conversion -----------------------------

  function attemptBase(job: Job, outcome: string, reasonCategory: string | null, recordCounts: Record<string, number>) {
    // The settings the row was evaluated with, so history matches the DAT even if the inputs changed since.
    const { period, agent } = job.settings ?? { period: periodInput.value, agent: currentAgent() };
    return {
      sourceMode: "data-only",
      reportType: job.reportType,
      period,
      outcome,
      reasonCategory,
      recordCounts,
      subject: { agentTin: agent.tin, agentBranch: agent.branch }
    };
  }

  async function convertJob(job: Job) {
    const evaluation = job.evaluation;
    const result = evaluation?.result;
    if (job.state !== "ready" || !evaluation || !result || !job.workbookBytes) return;
    job.state = "converting";
    render();
    try {
      const blob = new Blob([result.text], { type: "text/plain;charset=us-ascii" });
      const datSha256 = await sha256Hex(await blob.arrayBuffer());
      const saved = await postConversion({
        ...attemptBase(job, "SUCCESS", null, {
          totalRows: job.source.rows.length, validRecords: result.detailCount ?? 0, errorCount: 0
        }),
        controlTotals: parseControlTotals(result.summary),
        reconciliation: {
          sourceRecords: evaluation.sourceRows,
          datDetailRecords: result.detailCount,
          recordsMatch: evaluation.sourceRows === result.detailCount,
          grandTotalMatches: null,
          sapDocumentsMatch: null
        },
        datFile: { sha256: datSha256, bytes: blob.size, ...DatUiHelpers.datFileFacts(result.text) },
        source: { sha256: await sha256Hex(job.workbookBytes), worksheetName: job.sheetName }
      });
      const url = URL.createObjectURL(blob);
      job.download = { url, filename: result.filename, controlNo: saved?.docControlNo ?? null };
      job.state = "converted";
      job.errors = [];
      const link = document.createElement("a");
      link.href = url;
      link.download = result.filename;
      document.body.append(link);
      link.click();
      link.remove();
    } catch (error) {
      job.state = "failed";
      job.errors = [`The DAT file was not released: ${(error as Error).message}`];
    }
    render();
  }

  // Errors rows are recorded once as FAILED attempts, like the wizard does.
  async function recordFailure(job: Job) {
    if (job.state !== "errors" || job.fixedError || job.failureRecorded) return;
    job.failureRecorded = true;
    try {
      await postConversion(attemptBase(job, "FAILED", "CONVERSION_ERROR", {
        totalRows: job.source.rows.length, validRecords: 0, errorCount: job.errors.length
      }));
    } catch {
      job.errors = [...job.errors, "This attempt could not be recorded in the conversion history."];
    }
  }

  async function runExclusive(task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    render();
    try {
      await task();
    } finally {
      busy = false;
      render();
      if (DatAuth && DatAuth.refreshRecentExports) DatAuth.refreshRecentExports();
    }
  }

  convertAllButton.addEventListener("click", () => runExclusive(async () => {
    if (settingsProblems().length) return;
    for (const job of [...jobs]) {
      if (job.state === "ready") await convertJob(job);
      else if (job.state === "errors") await recordFailure(job);
    }
  }));

  clearButton.addEventListener("click", () => {
    for (const job of jobs) if (job.download) URL.revokeObjectURL(job.download.url);
    jobs = [];
    evaluateAll();
  });

  fileInput.addEventListener("change", () => {
    // Invariant: an <input type="file"> always has a FileList.
    const files = [...fileInput.files!];
    fileInput.value = "";
    if (files.length) runExclusive(() => addFiles(files));
  });

  templateButton.addEventListener("click", () => downloadTemplate(templateForm.value));
  periodInput.addEventListener("change", evaluateAll);
  for (const input of [...Object.values(agentInputs), ...Object.values(slspInputs)]) input.addEventListener("change", evaluateAll);
  defaultForm.addEventListener("change", () => templateForm.value = defaultForm.value);

  render();
}

setupBatch();
