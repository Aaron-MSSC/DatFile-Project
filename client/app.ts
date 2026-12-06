import { DatAuth } from "./auth-client.ts";
import { laterElement, presentElement, requireElement } from "./dom.ts";
import * as DatConverter from "../shared/converter.ts";
import * as DatSapWithholding from "../shared/sap-withholding.ts";
import * as DatSapJournals from "../shared/sap-journals.ts";
import * as DatBatch from "../shared/batch.ts";
import * as DatFinalTax from "../shared/final-tax.ts";
import { downloadTemplate, hasTemplate } from "./template-download.ts";
import { parseControlTotals, postConversion, sha256Hex } from "./conversion-api.ts";
import * as DatUiHelpers from "../shared/ui-helpers.ts";
import * as Autofill from "../shared/agent-autofill.ts";
import type { PullPlanOk } from "../shared/sap-withholding.ts";
import type { JournalPullPlanOk } from "../shared/sap-journals.ts";
import type { BuildDatResult, Cell } from "../shared/types.ts";
import type { PresentedRecord } from "../server/history.ts";
import type { Range, WorkBook } from "xlsx";

// Shapes produced by the shared modules, named here for the UI state below.
type AutofillState = ReturnType<typeof Autofill.createState>;
type SavedEntity = ReturnType<typeof Autofill.toAgent>;
type FieldKey = (typeof Autofill.FIELD_KEYS)[number];
type WithholdingSapSource = ReturnType<typeof DatSapWithholding.toSource>;
type JournalSapSource = ReturnType<typeof DatSapJournals.toSource>;
type SapSource = WithholdingSapSource | JournalSapSource;
type ReportLayout = ReturnType<typeof DatConverter.extractReportLayout>;
type ParsedErrors = ReturnType<typeof DatUiHelpers.parseConverterErrors>;
// POST /api/connectors/sap/pull response: the SAP payload plus its period and connection.
type SapPullMeta = { connection: { name: string; companyDB?: string }; from: string; to: string };
type WithholdingPullResponse = NonNullable<Parameters<typeof DatSapWithholding.toSource>[0]> & SapPullMeta & { kind?: "withholding" };
type JournalPullResponse = DatSapJournals.JournalPull & SapPullMeta;
type SapPullResponse = WithholdingPullResponse | JournalPullResponse;
type SapBranch = { BPLID?: unknown; BPLName?: unknown; Disabled?: unknown };
type SourceModeInfo = { accept: string; hint: string; drop: string; empty: string };

// The worksheet, layout or SAP data currently loaded, in buildDat's input shape.
type WorksheetSource = {
  headers: string[];
  rows: Cell[][];
  rowNumbers: number[];
  sheetName: string;
  metadata?: { agentTin?: string; agentBranch?: string; agentRdo?: string; agentName?: string };
  blockingErrors?: string[];
  warnings?: string[];
  notes?: string[];
  reconciliation?: ReportLayout["reconciliation"];
  sapAdapted?: SapSource;
};
type PreflightEntry = { rowNumber: number; values: Cell[] };
type Preflight = {
  result: BuildDatResult;
  parsed: ParsedErrors;
  errorCount: number;
  entries: PreflightEntry[];
  errorRowSet: Set<number>;
  rowsWithErrors: number;
};
type RecordCounts = { totalRows: number; validRecords: number | undefined; errorCount: number };

// SheetJS is loaded by its own <script> tag (vendor/xlsx.full.min.js), not bundled.
const XLSX = globalThis.XLSX;

  // Elements dereferenced while this module sets up use requireElement;
  // elements first dereferenced later, inside functions, use laterElement.
  // sapPeriod is also compared by identity, so it stays a nullable lookup.
  const form = requireElement<HTMLFormElement>("#converter-form");
  const fileInput = requireElement<HTMLInputElement>("#workbook-file");
  const dropzone = requireElement("#dropzone");
  const fileStatus = laterElement("#file-status");
  const worksheetControl = laterElement("#worksheet-control");
  const worksheetSelect = requireElement<HTMLSelectElement>("#worksheet");
  const reportType = requireElement<HTMLInputElement>("#report-type");
  const reportTypeChoices = [...document.querySelectorAll<HTMLInputElement>('input[name="report-type-choice"]')];
  const sourceModeChoices = [...document.querySelectorAll<HTMLInputElement>('input[name="source-mode"]')];
  const uploadHint = laterElement("#upload-hint");
  const dropTitle = laterElement("#drop-title");
  const periodInput = requireElement<HTMLInputElement>("#reporting-period");
  const agentInputs: Record<FieldKey, HTMLInputElement> = {
    tin: requireElement<HTMLInputElement>("#agent-tin"),
    branch: requireElement<HTMLInputElement>("#agent-branch"),
    rdo: requireElement<HTMLInputElement>("#agent-rdo"),
    name: requireElement<HTMLInputElement>("#agent-name")
  };
  const agentEntityInput = requireElement<HTMLInputElement>("#agent-entity");
  const agentEntityOptions = laterElement<HTMLDataListElement>("#agent-entity-options");
  const agentEntityHint = requireElement("#agent-entity-hint");
  const agentBanner = laterElement("#agent-autofill-banner");
  const agentBannerText = laterElement("#agent-autofill-text");
  const agentClearButton = requireElement<HTMLButtonElement>("#agent-clear");
  const agentSaveButton = requireElement<HTMLButtonElement>("#agent-save");
  const agentSaveStatus = laterElement("#agent-save-status");
  const AGENT_ENTITY_HINT = agentEntityHint.textContent;
  const previewCard = laterElement("#preview-card");
  const previewSummary = laterElement("#preview-summary");
  const previewTable = laterElement<HTMLTableElement>("#preview-table");
  const columnStatus = laterElement("#column-status");
  const convertButton = requireElement<HTMLButtonElement>("#convert-button");
  const convertAgainButton = requireElement<HTMLButtonElement>("#convert-again-button");
  const nextButton = requireElement<HTMLButtonElement>("#next-button");
  const backButton = requireElement<HTMLButtonElement>("#back-button");
  const wizardProgress = requireElement("#wizard-progress");
  const selectedFormBar = requireElement("#selected-form-bar");
  const selectedFormCode = requireElement("#selected-form-code");
  const selectedFormName = requireElement("#selected-form-name");
  const selectedFormChange = requireElement<HTMLButtonElement>("#selected-form-change");
  selectedFormChange.addEventListener("click", () => showStep(1));
  const templateDownload = requireElement("#template-download");
  const convertButtonLabel = requireElement("#convert-button-label");
  const resultTitle = requireElement("#result-title");
  const downloadResultLabel = requireElement("#download-result-label");
  const resultNotices = requireElement("#result-notices");
  const preflightNotices = requireElement("#preflight-notices");
  const agentSlspFields = requireElement("#agent-slsp-fields");
  const agentTradeName = requireElement<HTMLInputElement>("#agent-trade-name");
  const agentAddress1 = requireElement<HTMLInputElement>("#agent-address1");
  const agentAddress2 = requireElement<HTMLInputElement>("#agent-address2");
  const templateDownloadForm = requireElement("#template-download-form");
  requireElement<HTMLButtonElement>("#template-download-button")
    .addEventListener("click", () => downloadTemplate(reportType.value));
  const wizardStages = [...document.querySelectorAll<HTMLElement>("[data-wizard-stage]")];
  const wizardIndicators = [...document.querySelectorAll<HTMLElement>("[data-wizard-indicator]")];
  const errorMessage = requireElement("#error-message");
  const resultCard = laterElement("#result-card");
  const resultSummary = laterElement("#result-summary");
  const resultFilename = laterElement("#result-filename");
  const downloadResult = laterElement<HTMLAnchorElement>("#download-result");
  const sapPanel = laterElement("#sap-pull-panel");
  const sapStatus = laterElement("#sap-connection-status");
  const sapPeriod = document.querySelector<HTMLInputElement>("#sap-pull-period");
  const sapPullButton = requireElement<HTMLButtonElement>("#sap-pull-button");
  const sapBranchField = laterElement("#sap-pull-branch-field");
  const sapBranchSelect = requireElement<HTMLSelectElement>("#sap-pull-branch");
  const sapDocuments = laterElement("#sap-documents");
  const sapDocumentsSummary = laterElement("#sap-documents-summary");
  const sapDocumentsTable = requireElement<HTMLTableElement>("#sap-documents-table");
  const wizardCompactLabel = requireElement("#wizard-compact-label");
  const wizardCompactFill = requireElement("#wizard-compact-fill");
  const statTotalRows = laterElement("#stat-total-rows");
  const statValidRecords = laterElement("#stat-valid-records");
  const statValidCaption = laterElement("#stat-valid-caption");
  const statErrors = laterElement("#stat-errors");
  const statErrorsCard = laterElement("#stat-errors-card");
  const statTotals = laterElement("#stat-totals");
  const statTotalsCaption = laterElement("#stat-totals-caption");
  const gridFilterButtons = [...document.querySelectorAll<HTMLElement>("[data-grid-filter]")];
  const gridErrorRows = laterElement("#grid-error-rows");
  const gridPrev = requireElement<HTMLButtonElement>("#grid-prev");
  const gridNext = requireElement<HTMLButtonElement>("#grid-next");
  const gridPageLabel = laterElement("#grid-page-label");
  const issuesList = requireElement("#issues-list");
  const issuesCount = laterElement("#issues-count");
  const exportFacts = laterElement("#export-facts");
  const summaryCsvButton = requireElement<HTMLButtonElement>("#download-summary-csv");
  const summaryXlsxButton = requireElement<HTMLButtonElement>("#download-summary-xlsx");
  const printSummaryButton = requireElement<HTMLButtonElement>("#print-summary");
  const reconciliationPrint = laterElement("#reconciliation-print");

  const STEP_LABELS = ["Select form", "Upload & worksheet", "Metadata", "Pre-flight review", "Export"];
  const PREFLIGHT_STEP = 4;
  const EXPORT_STEP = 5;
  const GRID_PAGE_SIZE = 50;
  const NO_DETAIL_ROWS_ERROR = "No valid detail rows were found in the selected worksheet.";

  let workbook: WorkBook | null = null;
  // A File, or a stand-in carrying only the name for a SAP pull.
  let selectedFile: File | { name: string } | null = null;
  let source: WorksheetSource | null = null;
  let outputUrl: string | null = null;
  let currentStep = 1;
  let sourceMode: string = "data-only";
  let sapPull: SapPullResponse | null = null;
  let sapConnection: { configured: boolean; connectionName?: string; problems?: string[] } | null = null;
  const sapExcluded = new Set<string>();
  let sapBranchesLoaded = false;
  let agentState: AutofillState = Autofill.createState();
  let savedEntities: SavedEntity[] = [];
  let entitiesStatus = "idle"; // idle | loading | ready | unavailable
  // Pre-flight dry-run state: { result, parsed, errorCount, entries, errorRowSet }
  let preflight: Preflight | null = null;
  let preflightLogged = false;
  let gridFilter = "all";
  let gridPage = 0;
  // Last successful conversion, for the export center and the reconciliation summary.
  let lastExport: ReturnType<typeof buildExportRecord> | null = null;

  const SOURCE_MODES: Record<string, SourceModeInfo> = {
    "data-only": {
      accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      hint: "Use an <strong>.xlsx</strong> file with one header row followed by data rows. Legacy .xls files are not supported.",
      drop: "Drop your workbook here",
      empty: "No workbook selected"
    },
    "bir-report": {
      accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      hint: "Use the formatted BIR alphalist <strong>.xlsx</strong> (MAP, QAP or SAWT) with its title rows, numbered column headings and Grand Total.",
      drop: "Drop your BIR report workbook here",
      empty: "No workbook selected"
    },
    "sap-pull": {
      accept: "",
      hint: "Pull AP or AR invoices and credit memos with withholding tax (1601-EQ, 2550M/Q), or the invoices of one month and branch for the Sales and Purchase Journals (SJ, PJ), from <strong>SAP Business One</strong> through the BIR API Integration service. The pull only starts when you select it.",
      drop: "",
      empty: "No SAP documents pulled"
    }
  };

  fileInput.addEventListener("change", () => {
    // Invariant: an <input type="file"> always has a FileList.
    const [file] = fileInput.files!;
    if (file) {
      loadWorkbook(file);
    }
  });

  for (const eventName of ["dragenter", "dragover"]) {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.add("drag-over");
    });
  }

  for (const eventName of ["dragleave", "drop"]) {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.remove("drag-over");
    });
  }

  dropzone.addEventListener("drop", (event) => {
    // Invariant: drop events always carry a DataTransfer.
    const [file] = event.dataTransfer!.files;
    if (file) {
      loadWorkbook(file);
    }
  });

  worksheetSelect.addEventListener("change", () => {
    renderWorksheet();
    clearResult();
  });

  form.addEventListener("input", (event) => {
    // Cast: input events here come from the form's input and select controls.
    if (event.target === sapPeriod || event.target === sapBranchSelect) {
      updateSapPullButton();
      return;
    }
    if ((event.target as HTMLInputElement).dataset && (event.target as HTMLInputElement).dataset.documentKey) {
      return;
    }
    handleFormChange();
  });
  sapPullButton.addEventListener("click", pullFromSap);
  sapDocumentsTable.addEventListener("change", (event) => {
    // Cast: change events here come from the document checkboxes rendered by renderSapDocuments.
    const key = (event.target as HTMLInputElement).dataset && (event.target as HTMLInputElement).dataset.documentKey;
    if (!key) return;
    if ((event.target as HTMLInputElement).checked) sapExcluded.delete(key);
    else sapExcluded.add(key);
    renderWorksheet();
  });
  for (const key of Autofill.FIELD_KEYS) {
    agentInputs[key].addEventListener("input", () => handleAgentInput(key));
    agentInputs[key].addEventListener("blur", () => showAgentFieldError(key));
  }
  // A typed registered name that exactly matches one saved entity fills the
  // remaining fields (manual values are kept).
  agentInputs.name.addEventListener("change", () => {
    if (entitiesStatus !== "ready") return;
    const match = Autofill.findByName(savedEntities, agentInputs.name.value);
    if (match.entity) applyEntity(match.entity, { explicit: false });
  });
  agentEntityInput.addEventListener("input", () => {
    const entity = Autofill.findByLabel(savedEntities, agentEntityInput.value);
    if (entity) {
      applyEntity(entity, { explicit: true });
      agentEntityHint.textContent = AGENT_ENTITY_HINT;
    }
  });
  agentClearButton.addEventListener("click", () => {
    resetAgentFields();
    handleFormChange();
    agentInputs.tin.focus();
  });
  agentSaveButton.addEventListener("click", saveAgentAsEntity);
  nextButton.addEventListener("click", advanceStep);
  convertAgainButton.addEventListener("click", startNewConversion);
  backButton.addEventListener("click", () => {
    if (currentStep > 1) {
      showStep(currentStep - 1);
    }
  });
  gridFilterButtons.forEach((button) => {
    button.addEventListener("click", () => {
      // Invariant: the [data-grid-filter] selector only matches buttons that have the attribute.
      gridFilter = button.dataset.gridFilter!;
      gridPage = 0;
      gridFilterButtons.forEach((item) => item.classList.toggle("is-active", item === button));
      renderGrid();
    });
  });
  gridPrev.addEventListener("click", () => {
    if (gridPage > 0) {
      gridPage -= 1;
      renderGrid();
    }
  });
  gridNext.addEventListener("click", () => {
    gridPage += 1;
    renderGrid();
  });
  issuesList.addEventListener("click", (event) => {
    // Cast: click targets inside the issues list are elements.
    const item = (event.target as Element).closest<HTMLElement>("[data-jump-row]");
    if (item) jumpToRow(Number(item.dataset.jumpRow));
  });
  summaryCsvButton.addEventListener("click", downloadSummaryCsv);
  summaryXlsxButton.addEventListener("click", downloadSummaryXlsx);
  printSummaryButton.addEventListener("click", printSummary);
  // Leaving the converter view while pre-flight still flags errors counts as a blocked attempt.
  document.addEventListener("dat:view-change", (event) => {
    if (event.detail && event.detail.targetId !== "converter-view" && currentStep === PREFLIGHT_STEP) {
      logBlockedAttempt();
    }
  });
  form.addEventListener("change", (event) => {
    // Cast: change events here come from the form's input and select controls.
    if ((event.target as HTMLInputElement).matches('input[name="report-type-choice"]')) {
      reportType.value = (event.target as HTMLInputElement).value;
      reportTypeChoices.forEach((choice) => {
        presentElement(choice.closest(".report-option"), ".report-option").classList.toggle("is-selected", choice.checked);
      });
      clearResult();
      updateSapPullButton();
      updateTemplateLink();
      if (selectedFile) {
        renderWorksheet();
      } else {
        updateReadyState();
      }
    } else if ((event.target as HTMLInputElement).matches('input[name="source-mode"]')) {
      setSourceMode((event.target as HTMLInputElement).value);
    } else if (event.target === sapPeriod || event.target === sapBranchSelect || (event.target as HTMLInputElement).dataset.documentKey) {
      return;
    } else {
      handleFormChange();
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // Generate only from the pre-flight step. Enter in a field on an earlier
    // step would otherwise submit through the hidden Generate button.
    if (currentStep !== PREFLIGHT_STEP || !preflight || preflight.errorCount > 0) {
      return;
    }
    convertWorkbook();
  });
  showStep(currentStep);

  function showError(message: string) {
    errorMessage.textContent = message;
    errorMessage.classList.remove("hidden");
    resultCard().classList.add("hidden");
  }

  function clearError() {
    errorMessage.textContent = "";
    errorMessage.classList.add("hidden");
  }

  function clearResult() {
    resultCard().classList.add("hidden");
    clearError();
    lastExport = null;
    // Inputs changed: a previous pre-flight no longer describes them.
    // Re-entering step 4 runs a fresh dry run.
    if (currentStep !== PREFLIGHT_STEP) preflight = null;
    if (outputUrl) {
      URL.revokeObjectURL(outputUrl);
      outputUrl = null;
      downloadResult().removeAttribute("href");
    }
  }

  function startNewConversion() {
    if (currentStep === PREFLIGHT_STEP) logBlockedAttempt();
    clearResult();
    form.reset();
    resetAgentFields();
    resetLoadedFile();
    setSourceMode("data-only");
    previewTable().replaceChildren();
    preflight = null;
    gridFilter = "all";
    gridPage = 0;
    gridFilterButtons.forEach((item) => item.classList.toggle("is-active", item.dataset.gridFilter === "all"));
    exportFacts().replaceChildren();
    previewSummary().textContent = "Review the worksheet before creating the DAT file.";
    columnStatus().textContent = "";
    columnStatus().classList.remove("is-error");
    reportTypeChoices.forEach((choice) => {
      choice.checked = false;
      presentElement(choice.closest(".report-option"), ".report-option").classList.remove("is-selected");
    });
    reportType.value = "";
    showStep(1);
  }

  function resetLoadedFile() {
    workbook = null;
    sapPull = null;
    sapExcluded.clear();
    sapDocuments().classList.add("hidden");
    sapDocumentsTable.replaceChildren();
    selectedFile = null;
    source = null;
    fileInput.value = "";
    worksheetSelect.replaceChildren();
    worksheetSelect.disabled = true;
    worksheetControl().classList.add("hidden");
    previewCard().classList.add("hidden");
    // Invariant: sourceMode only takes values that passed the SOURCE_MODES check in setSourceMode.
    fileStatus().textContent = SOURCE_MODES[sourceMode]!.empty;
  }

  function setSourceMode(mode: string) {
    if (!SOURCE_MODES[mode]) return;
    const changed = mode !== sourceMode;
    sourceMode = mode;
    sourceModeChoices.forEach((choice) => {
      choice.checked = choice.value === mode;
      presentElement(choice.closest(".report-option"), ".report-option").classList.toggle("is-selected", choice.checked);
    });
    fileInput.accept = SOURCE_MODES[mode].accept;
    uploadHint().innerHTML = SOURCE_MODES[mode].hint;
    dropTitle().textContent = SOURCE_MODES[mode].drop;
    const isSap = mode === "sap-pull";
    dropzone.classList.toggle("hidden", isSap);
    sapPanel().classList.toggle("hidden", !isSap);
    if (isSap) {
      if (!presentElement(sapPeriod, "#sap-pull-period").value && periodInput.value) presentElement(sapPeriod, "#sap-pull-period").value = periodInput.value;
      loadSapStatus();
    }
    if (changed) {
      clearResult();
      resetLoadedFile();
      updateReadyState();
    }
    updateTemplateLink();
  }

  // 0619-F and 2306 produce Excel worksheets; every other form produces a DAT file.
  function isWorksheetOutput() {
    return DatFinalTax.isWorksheetForm(reportType.value);
  }

  function outputRecords() {
    return isWorksheetOutput() ? "worksheet payee records" : "DAT detail records";
  }

  function outputNoun() {
    return isWorksheetOutput() ? "Excel worksheet" : "DAT file";
  }

  function updateOutputLabels() {
    const excel = isWorksheetOutput();
    convertButtonLabel.textContent = excel ? "Generate Excel worksheet" : "Generate DAT file";
    resultTitle.textContent = excel ? "Excel worksheet is ready" : "DAT file is ready";
    downloadResultLabel.textContent = excel ? "Download Excel worksheet" : "Download DAT file";
    // Only the SLSP header carries a trade name and address.
    agentSlspFields.classList.toggle("hidden", !Object.hasOwn(DatConverter.SLSP_REPORTS, reportType.value));
  }

  function buildOutput(current: WorksheetSource, withFile: boolean): DatFinalTax.WorksheetResult {
    const input = {
      headers: current.headers,
      rows: current.rows,
      rowNumbers: current.rowNumbers,
      reportType: reportType.value,
      period: periodInput.value,
      agent: {
        ...currentAgent(),
        tradeName: agentTradeName.value,
        address1: agentAddress1.value,
        address2: agentAddress2.value
      }
    };
    return isWorksheetOutput()
      ? DatFinalTax.buildWorksheet(withFile ? XLSX : null, input)
      : DatConverter.buildDat(input);
  }

  function renderNotices(list: HTMLElement, notices: string[] | undefined) {
    list.replaceChildren(...(notices || []).map((notice) => {
      const item = document.createElement("li");
      item.textContent = notice;
      return item;
    }));
    list.classList.toggle("hidden", !list.childElementCount);
  }

  // Offered in step 1 as soon as a form with a template is selected.
  function updateTemplateLink() {
    const show = hasTemplate(reportType.value);
    templateDownload.classList.toggle("hidden", !show);
    if (show) templateDownloadForm.textContent = `Download ${reportType.value} Excel template`;
  }

  function handleFormChange() {
    clearResult();
    updateReadyState();
  }

  function advanceStep() {
    clearError();
    if (currentStep === 1 && !reportType.value) {
      showError("Select the BIR report you want to create before continuing.");
      return;
    }
    if (currentStep === 2 && (!selectedFile || !source || !source.headers.length)) {
      showError(sourceMode === "sap-pull"
        ? "Pull the SAP Business One documents for the report period before continuing."
        : "Choose a valid .xlsx workbook with a recognisable header row before continuing.");
      return;
    }
    if (currentStep === 3 && !periodInput.value) {
      showError("Choose a report period before continuing.");
      return;
    }
    if (currentStep === 3 && !Object.values(agentInputs).every((input) => input.value.trim())) {
      validateAgentFields();
      showError("Complete all withholding agent details before continuing.");
      return;
    }
    if (currentStep === 3) {
      const problems = validateAgentFields();
      if (problems.length) {
        showError(`Correct the withholding agent details before continuing:\n${problems.join("\n")}`);
        return;
      }
    }
    if (currentStep < PREFLIGHT_STEP) {
      showStep(currentStep + 1);
    }
  }

  function showStep(step: number) {
    const previousStep = currentStep;
    if (previousStep === PREFLIGHT_STEP && step !== PREFLIGHT_STEP) {
      logBlockedAttempt();
    }
    currentStep = step;
    clearError();
    if (currentStep === PREFLIGHT_STEP) {
      if (previousStep !== PREFLIGHT_STEP) {
        preflightLogged = false;
        gridPage = 0;
      }
      runPreflight();
    }
    wizardStages.forEach((stage) => {
      const stageNumber = Number(stage.dataset.wizardStage);
      const ready = stageNumber === PREFLIGHT_STEP
        ? Boolean(source && source.headers.length)
        : stageNumber === EXPORT_STEP
          ? Boolean(lastExport)
          : true;
      stage.classList.toggle("hidden", !(stageNumber === currentStep && ready));
    });
    // From step 2 on, keep the chosen form visible above the stage.
    const chosen = reportTypeChoices.find((choice) => choice.checked)?.closest(".report-option");
    selectedFormCode.textContent = chosen?.querySelector(".report-code")?.textContent ?? reportType.value;
    selectedFormName.textContent = chosen?.querySelector("strong")?.textContent ?? "";
    selectedFormBar.classList.toggle("hidden", currentStep === 1 || !reportType.value);
    // Like Back, Change is not offered once the DAT file has been generated.
    selectedFormChange.classList.toggle("hidden", currentStep === EXPORT_STEP);
    updateTemplateLink();
    updateOutputLabels();
    wizardCompactLabel.textContent = `Step ${currentStep} of ${wizardStages.length} · ${STEP_LABELS[currentStep - 1]}`;
    wizardCompactFill.style.width = `${(currentStep / wizardStages.length) * 100}%`;
    wizardIndicators.forEach((indicator) => {
      const indicatorStep = Number(indicator.dataset.wizardIndicator);
      const isCurrent = indicatorStep === currentStep;
      const isComplete = indicatorStep < currentStep;
      indicator.classList.toggle("is-current", isCurrent);
      indicator.classList.toggle("is-complete", isComplete);
      if (isCurrent) {
        indicator.setAttribute("aria-current", "step");
      } else {
        indicator.removeAttribute("aria-current");
      }
    });
    wizardProgress.textContent = `Step ${currentStep} of ${wizardStages.length}`;
    backButton.classList.toggle("hidden", currentStep === 1 || currentStep === EXPORT_STEP);
    nextButton.classList.toggle("hidden", currentStep >= PREFLIGHT_STEP);
    convertButton.classList.toggle("hidden", currentStep !== PREFLIGHT_STEP);
    if (currentStep === 3) loadSavedEntities(false);
    updateReadyState();
  }

  async function loadWorkbook(file: File) {
    clearResult();
    resetLoadedFile();
    convertButton.disabled = true;
    updateReadyState();
    previewCard().classList.add("hidden");
    worksheetControl().classList.add("hidden");
    fileStatus().textContent = file.name;

    if (!file.name.toLowerCase().endsWith(".xlsx")) {
      fileStatus().textContent = "Unsupported file type";
      showError("Choose an .xlsx workbook. Legacy .xls files are not supported by the documented converter.");
      return;
    }

    try {
      const bytes = await file.arrayBuffer();
      const parsed = XLSX.read(bytes, { type: "array", cellDates: true });
      if (!parsed.SheetNames.length) {
        throw new Error("The workbook does not contain any worksheets.");
      }

      workbook = parsed;
      selectedFile = file;
      worksheetSelect.replaceChildren();
      for (const [index, name] of parsed.SheetNames.entries()) {
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = name;
        worksheetSelect.append(option);
      }

      worksheetSelect.disabled = false;
      worksheetSelect.value = "0";
      worksheetControl().classList.remove("hidden");
      fileStatus().textContent = `${file.name} · ${(file.size / 1024).toFixed(0)} KB`;
      renderWorksheet();
      clearError();
      updateReadyState();
    } catch (error) {
      fileStatus().textContent = "Could not read workbook";
      showError(`Unable to open this .xlsx file: ${(error as Error).message}`);
    }
  }

  function getWorksheetSource(): WorksheetSource | null {
    if (sourceMode === "sap-pull") {
      if (!sapPull) return null;
      const adapted: SapSource = sapPull.kind === "journal"
        ? DatSapJournals.toSource(sapPull, { reportType: reportType.value, excluded: sapExcluded })
        : DatSapWithholding.toSource(sapPull, { reportType: reportType.value, excluded: sapExcluded });
      renderSapDocuments(adapted);
      return {
        headers: adapted.headers,
        rows: adapted.rows,
        rowNumbers: adapted.rowNumbers,
        sheetName: `${sapPull.connection.name} pull`,
        metadata: adapted.metadata,
        blockingErrors: adapted.errors,
        warnings: adapted.warnings,
        notes: adapted.notes,
        sapAdapted: adapted
      };
    }

    if (!workbook) {
      return null;
    }

    // Cast: an out-of-range index gives undefined, which reads Sheets["undefined"] (no
    // sheet) and returns null below, exactly as in JS. Past that check it is a real name.
    const sheetName = workbook.SheetNames[Number(worksheetSelect.value)] as string;
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) {
      return null;
    }

    const matrix = XLSX.utils.sheet_to_json<Cell[]>(sheet, {
      header: 1,
      raw: true,
      defval: "",
      blankrows: true
    });

    if (sourceMode === "bir-report") {
      const range = sheet["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]) : { s: { r: 0, c: 0 } };
      const merges = (sheet["!merges"] || []).map((merge: Range) => ({
        s: { r: merge.s.r - range.s.r, c: merge.s.c - range.s.c },
        e: { r: merge.e.r - range.s.r, c: merge.e.c - range.s.c }
      }));
      const layout = DatConverter.extractReportLayout(matrix, {
        merges,
        rowOffset: range.s.r,
        reportType: reportType.value
      });
      return {
        headers: layout.headers,
        rows: layout.rows,
        rowNumbers: layout.rowNumbers,
        sheetName,
        metadata: layout.metadata,
        blockingErrors: layout.errors,
        warnings: layout.warnings,
        notes: layout.notes,
        reconciliation: layout.reconciliation
      };
    }
    // Excel data-only layout, read the same way as a batch worksheet.
    return { ...DatBatch.dataOnlySource(matrix), sheetName };
  }

  function renderWorksheet() {
    source = getWorksheetSource();
    previewTable().replaceChildren();
    clearResult();

    if (!source || !source.headers.length) {
      previewCard().classList.add("hidden");
      previewSummary().textContent = "This worksheet is empty.";
      columnStatus().textContent = "Select a worksheet with a header row and payee records.";
      if (source && source.blockingErrors && source.blockingErrors.length) {
        showError(source.blockingErrors.join("\n"));
      }
      updateReadyState();
      return;
    }

    prefillAgentDetails(source.metadata);

    // The full data grid is rendered by the pre-flight step (runPreflight / renderGrid).
    previewSummary().textContent = `${source.sheetName} · ${source.headers.length} column(s) · ${DatUiHelpers.countNonBlankRows(source.rows)} non-blank row(s)`;

    const missing = DatConverter.getMissingColumns(source.headers, reportType.value);
    const suggestions = DatConverter.getColumnSuggestions(source.headers, reportType.value);
    const blocking = source.blockingErrors || [];
    const advisories = [...(source.warnings || []), ...(source.notes || [])];
    const reconciliationText = source.reconciliation && source.reconciliation.matches
      ? ` Grand Total reconciled: income ${source.reconciliation.reportIncome}, tax withheld ${source.reconciliation.reportWithheld}.`
      : source.sapAdapted ? describeSapReconciliation(source.sapAdapted, true) : "";

    columnStatus().classList.toggle("is-error", missing.length > 0 || blocking.length > 0);
    if (blocking.length) {
      columnStatus().textContent = `Fix these issues before conversion:\n${blocking.join("\n")}` +
        (advisories.length ? `\n\nNotes:\n${advisories.join("\n")}` : "");
      fileStatus().textContent = `${selectedFile ? selectedFile.name : "Source"} \u00b7 ${blocking.length} issue(s) to fix (see preview)`;
    } else if (sourceMode !== "data-only") {
      columnStatus().textContent = `Source read successfully.${reconciliationText}` +
        (advisories.length ? `\n${advisories.join("\n")}` : "");
    } else if (missing.length) {
      const suggestionText = suggestions.length
        ? ` Possible matches: ${suggestions.map((item) =>
            `${item.sourceHeader} \u2192 ${item.field}`
          ).join(", ")}.`
        : "";
      columnStatus().textContent =
        `Required columns not found: ${missing.join(", ")}. Use the column headings for the selected report.${suggestionText}`;
    } else if (suggestions.length) {
      columnStatus().textContent =
        `Possible ambiguous column matches: ${suggestions.map((item) =>
          `${item.sourceHeader} \u2192 ${item.field}`
        ).join(", ")}. Review these before conversion.`;
    } else {
      columnStatus().textContent = "Required columns found. Review the pre-flight results below.";
    }
    previewCard().classList.remove("hidden");
    showStep(currentStep);
  }

  function updateReadyState() {
    const hasSource = Boolean(selectedFile && source && source.headers.length);
    const hasAgentDetails = Object.values(agentInputs).every((input) => input.value.trim());
    const hasReportType = Boolean(reportType.value);
    const hasReportPeriod = Boolean(periodInput.value);
    // Invariant: hasSource is true only when source is set, so source! below is safe.
    const requiredColumnsPresent = hasSource &&
      DatConverter.getMissingColumns(source!.headers, reportType.value).length === 0 &&
      !(source!.blockingErrors && source!.blockingErrors.length);

    const preflightClean = Boolean(preflight && preflight.errorCount === 0);

    nextButton.disabled = currentStep === 1
      ? !hasReportType
      : currentStep === 2
        ? !hasSource
        : currentStep === 3
          ? !(hasReportPeriod && hasAgentDetails)
          : true;
    convertButton.disabled = !(hasReportType && hasSource && hasReportPeriod &&
      hasAgentDetails && requiredColumnsPresent && preflightClean);
  }

  let converting = false;

  async function convertWorkbook() {
    if (converting) return;
    clearError();
    resultCard().classList.add("hidden");

    if (!source || !selectedFile) {
      showError("Choose a valid source file before converting.");
      return;
    }

    if (source.blockingErrors && source.blockingErrors.length) {
      showError(source.blockingErrors.join("\n"));
      recordAttempt("BLOCKED", "SOURCE_BLOCKED", {
        totalRows: source.rows.length, validRecords: 0, errorCount: source.blockingErrors.length
      });
      return;
    }

    const suggestions = DatConverter.getColumnSuggestions(source.headers, reportType.value);
    if (suggestions.length) {
      const confirmed = window.confirm(
        `Review possible column matches:\n${suggestions.map((item) =>
          `${item.sourceHeader} \u2192 ${item.field}`
        ).join("\n")}\n\nContinue only if these mappings are correct?`
      );
      if (!confirmed) {
        showError("Conversion stopped. Confirm or rename the ambiguous worksheet column headings.");
        return;
      }
    }

    const result = buildOutput(source, true);

    if (result.errors.length) {
      showError(result.errors.join("\n"));
      recordAttempt("FAILED", "CONVERSION_ERROR", {
        totalRows: source.rows.length, validRecords: 0, errorCount: result.errors.length
      });
      return;
    }

    if (source.sapAdapted) {
      const problems = reconcileSap(source.sapAdapted, result);
      if (problems.length) {
        showError(`The DAT file was not created because it does not reconcile with the SAP documents:\n${problems.join("\n")}`);
        recordAttempt("BLOCKED", "RECONCILIATION_MISMATCH", {
          totalRows: source.rows.length, validRecords: 0, errorCount: problems.length
        });
        return;
      }
    }

    // Phase 8.1: the history record is written before the download is
    // released. If it cannot be saved, the DAT file is not offered.
    converting = true;
    convertButton.disabled = true;
    // The form and step must not change while the record is being saved:
    // attemptBase and the export record read the current form.
    selectedFormChange.disabled = true;
    backButton.disabled = true;
    let saved;
    let blob;
    try {
      blob = result.bytes
        ? new Blob([result.bytes as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
        : new Blob([result.text], { type: "text/plain;charset=us-ascii" });
      const datSha256 = await sha256Hex(await blob.arrayBuffer());
      // An Excel worksheet has no text lines; its record count is the payee rows.
      const facts = result.bytes
        ? { recordCount: result.detailCount ?? 0, lineEndings: "NONE" }
        : DatUiHelpers.datFileFacts(result.text);
      const sourceRows = DatUiHelpers.countNonBlankRows(source.rows);
      saved = await postConversion({
        ...attemptBase("SUCCESS", null, {
          totalRows: source.rows.length, validRecords: result.detailCount, errorCount: 0
        }),
        controlTotals: parseControlTotals(result.summary),
        reconciliation: {
          sourceRecords: sourceRows,
          datDetailRecords: result.detailCount,
          recordsMatch: sourceRows === result.detailCount,
          grandTotalMatches: source.reconciliation ? Boolean(source.reconciliation.matches) : null,
          sapDocumentsMatch: source.sapAdapted ? Boolean(source.sapAdapted.reconciliation && source.sapAdapted.reconciliation.matches) : null
        },
        datFile: { sha256: datSha256, bytes: blob.size, ...facts },
        source: await sourceFingerprint()
      });
    } catch (error) {
      showError(`The ${outputNoun()} was not released: ${(error as Error).message}`);
      return;
    } finally {
      converting = false;
      selectedFormChange.disabled = false;
      backButton.disabled = false;
      updateReadyState();
    }

    if (outputUrl) {
      URL.revokeObjectURL(outputUrl);
    }
    outputUrl = URL.createObjectURL(blob);
    downloadResult().href = outputUrl;
    downloadResult().download = result.filename;

    // Invariant: an error-free buildDat result always carries a summary.
    resultSummary().textContent = result.summary!;
    resultFilename().textContent = result.filename;
    renderNotices(resultNotices, result.notices);
    resultCard().classList.remove("hidden");
    lastExport = buildExportRecord(result, blob.size, saved);
    renderExportFacts(lastExport);
    showStep(EXPORT_STEP);
    downloadResult().click();
    refreshHistoryViews();
  }

  // ---------------------------------------------------------------------
  // Conversion history (Phase 8). Metadata, counts, totals and hashes only:
  // the agent TIN and branch are sent so the server can derive a keyed
  // supersession link, and are not stored.
  // ---------------------------------------------------------------------

  async function sourceFingerprint() {
    // Invariant: only convertWorkbook calls this, after checking that source and selectedFile are set.
    if (sourceMode === "sap-pull") {
      const adapted = source!.sapAdapted;
      const text = DatUiHelpers.sapDocumentListText(adapted ? adapted.documents : []);
      return {
        sha256: await sha256Hex(new TextEncoder().encode(text)),
        connectionName: sapPull ? sapPull.connection.name : null,
        from: sapPull ? sapPull.from : null,
        to: sapPull ? sapPull.to : null,
        documentCount: adapted && adapted.reconciliation ? adapted.reconciliation.includedDocuments : 0
      };
    }
    // Cast: outside SAP mode, selectedFile is the File the user chose.
    const bytes = await (selectedFile as File).arrayBuffer();
    return {
      sha256: await sha256Hex(bytes),
      worksheetName: source!.sheetName
    };
  }

  function attemptBase(outcome: string, reasonCategory: string | null, recordCounts: RecordCounts) {
    const agent = currentAgent();
    return {
      sourceMode,
      reportType: reportType.value,
      period: periodInput.value,
      outcome,
      reasonCategory,
      recordCounts,
      subject: { agentTin: agent.tin, agentBranch: agent.branch }
    };
  }


  // Failed and blocked attempts are recorded too. Nothing is downloaded, so a
  // failed save is reported next to the conversion error instead.
  function recordAttempt(outcome: string, reasonCategory: string, recordCounts: RecordCounts) {
    postConversion(attemptBase(outcome, reasonCategory, recordCounts))
      .then(refreshHistoryViews)
      .catch(() => {
        errorMessage.textContent += "\n\nThis attempt could not be recorded in the conversion history.";
      });
  }

  function refreshHistoryViews() {
    if (DatAuth && DatAuth.refreshRecentExports) {
      DatAuth.refreshRecentExports();
    }
  }

  // Pre-fills empty withholding-agent fields from the source file; never
  // overwrites values already in the fields. The user still confirms them.
  function prefillAgentDetails(metadata: WorksheetSource["metadata"]) {
    if (!metadata) return;
    const values = {
      tin: metadata.agentTin,
      branch: metadata.agentBranch,
      rdo: metadata.agentRdo,
      name: metadata.agentName
    };
    syncAgentStateFromInputs();
    agentState = Autofill.applyValues(agentState, values, { sourceLabel: "the source file", onlyEmpty: true }).state;
    renderAgentFields();
  }

  // ----------------------- Withholding-agent auto-fill -----------------------

  // Values the converter receives: TIN without its display dashes.
  function currentAgent() {
    // Cast: the loop below sets every FIELD_KEYS key.
    const agent = {} as SavedEntity;
    for (const key of Autofill.FIELD_KEYS) agent[key] = Autofill.toSubmitValue(key, agentInputs[key].value);
    return agent;
  }

  // Picks up anything that changed the inputs outside the handlers (form.reset).
  function syncAgentStateFromInputs() {
    for (const key of Autofill.FIELD_KEYS) {
      if (agentInputs[key].value !== agentState.fields[key].value) {
        agentState = Autofill.editField(agentState, key, agentInputs[key].value);
      }
    }
  }

  function renderAgentFields() {
    for (const key of Autofill.FIELD_KEYS) {
      const input = agentInputs[key];
      const field = agentState.fields[key];
      if (input.value !== field.value) input.value = field.value;
      const wrapper = presentElement(input.closest(".field"), ".field");
      const isAuto = field.origin === "auto";
      wrapper.classList.toggle("is-autofilled", isAuto);
      requireElement(".autofill-badge", wrapper).classList.toggle("hidden", !isAuto);
    }
    const anyAuto = Autofill.hasAutoFilled(agentState);
    const anyValue = Autofill.FIELD_KEYS.some((key) => agentState.fields[key].value.trim());
    agentBanner().classList.toggle("hidden", !anyValue);
    agentBannerText().textContent = anyAuto
      ? `Auto-filled from ${agentState.sourceLabel || "saved details"}. Edit any field to override it.`
      : "Entered manually.";
  }

  function showAgentFieldError(key: FieldKey) {
    const input = agentInputs[key];
    const value = input.value;
    const message = value.trim() ? Autofill.validateField(key, value) : "";
    requireElement(`#agent-${key}-error`).textContent = message;
    presentElement(input.closest(".field"), ".field").classList.toggle("is-invalid", Boolean(message));
    input.setAttribute("aria-invalid", message ? "true" : "false");
  }

  function clearAgentFieldErrors() {
    for (const key of Autofill.FIELD_KEYS) {
      requireElement(`#agent-${key}-error`).textContent = "";
      presentElement(agentInputs[key].closest(".field"), ".field").classList.remove("is-invalid");
      agentInputs[key].removeAttribute("aria-invalid");
    }
  }

  // Returns the list of problems and marks each invalid field.
  function validateAgentFields() {
    const problems: string[] = [];
    for (const key of Autofill.FIELD_KEYS) {
      const message = Autofill.validateField(key, agentInputs[key].value);
      requireElement(`#agent-${key}-error`).textContent = message;
      presentElement(agentInputs[key].closest(".field"), ".field").classList.toggle("is-invalid", Boolean(message));
      if (message) problems.push(`${Autofill.fieldLabel(key)}: ${message}`);
    }
    return problems;
  }

  function applyEntity(entity: SavedEntity, { explicit }: { explicit: boolean }) {
    const result = Autofill.applyValues(agentState, entity, {
      sourceLabel: `saved entity “${entity.name}”`,
      replaceManual: explicit
    });
    agentState = result.state;
    renderAgentFields();
    clearAgentFieldErrors();
    if (!explicit && result.filled) {
      agentEntityHint.textContent = `Matched saved entity “${entity.name}”. Fields you typed were kept.`;
    }
    handleFormChange();
  }

  function resetAgentFields() {
    agentState = Autofill.createState();
    agentEntityInput.value = "";
    agentEntityHint.textContent = AGENT_ENTITY_HINT;
    agentSaveStatus().textContent = "";
    renderAgentFields();
    clearAgentFieldErrors();
  }

  async function loadSavedEntities(force: boolean) {
    if (!force && (entitiesStatus === "loading" || entitiesStatus === "ready")) return;
    entitiesStatus = "loading";
    try {
      const response = await fetch("/api/entities", { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Saved entities are not available.");
      savedEntities = Array.isArray(body.entities) ? body.entities : [];
      entitiesStatus = "ready";
      agentEntityOptions().replaceChildren(...savedEntities.map((entity) => {
        const option = document.createElement("option");
        option.value = Autofill.entityLabel(entity);
        return option;
      }));
      agentEntityInput.disabled = false;
      agentSaveButton.disabled = false;
      if (!savedEntities.length) {
        agentEntityHint.textContent = "No saved entities yet. Type the details below, then use “Save as entity” to reuse them.";
      }
    } catch (error) {
      entitiesStatus = "unavailable";
      savedEntities = [];
      agentEntityOptions().replaceChildren();
      agentEntityInput.disabled = true;
      agentSaveButton.disabled = true;
      agentEntityHint.textContent = `${(error as Error).message} Enter the details manually.`;
    }
  }

  function handleAgentInput(key: FieldKey) {
    const input = agentInputs[key];
    agentSaveStatus().textContent = "";
    if (key === "tin") {
      const caret = input.selectionStart ?? input.value.length;
      const digitsBeforeCaret = Autofill.digitsOnly(input.value.slice(0, caret)).length;
      const parsed = Autofill.parseTinInput(input.value);
      const formatted = Autofill.formatTin(parsed.tin);
      agentState = Autofill.editField(agentState, "tin", formatted);
      if (parsed.branch !== null) {
        // A pasted XXX-XXX-XXX-BBBB value carries its own branch code.
        agentState = Autofill.editField(agentState, "branch", parsed.branch);
      }
      input.value = formatted;
      const position = parsed.branch !== null
        ? formatted.length
        : Autofill.caretAfterDigits(formatted, digitsBeforeCaret);
      input.setSelectionRange(position, position);
    } else if (key === "branch" || key === "rdo") {
      const digits = Autofill.digitsOnly(input.value);
      if (digits !== input.value) input.value = digits;
      agentState = Autofill.editField(agentState, key, digits);
    } else {
      agentState = Autofill.editField(agentState, key, input.value);
    }
    if (presentElement(input.closest(".field"), ".field").classList.contains("is-invalid")) showAgentFieldError(key);

    if ((key === "tin" || key === "branch") && entitiesStatus === "ready") {
      const tin = Autofill.digitsOnly(agentState.fields.tin.value);
      const match = Autofill.findByTin(savedEntities, tin, agentState.fields.branch.value);
      if (match.entity) {
        applyEntity(match.entity, { explicit: false });
        return;
      }
      agentEntityHint.textContent = tin.length === 9 && match.matches > 1
        ? `${match.matches} branches are saved for this TIN. Choose one under Saved entity or enter the branch code.`
        : AGENT_ENTITY_HINT;
    }
    renderAgentFields();
  }

  async function saveAgentAsEntity() {
    const problems = validateAgentFields();
    if (problems.length) {
      agentSaveStatus().textContent = "Fix the highlighted fields before saving.";
      return;
    }
    agentSaveButton.disabled = true;
    agentSaveStatus().textContent = "Saving…";
    try {
      const response = await fetch("/api/entities", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(currentAgent())
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "The entity could not be saved.");
      agentSaveStatus().textContent = body.created ? "Saved as a new entity." : "Saved entity updated.";
      await loadSavedEntities(true);
      agentEntityInput.value = Autofill.entityLabel(body.entity);
    } catch (error) {
      agentSaveStatus().textContent = (error as Error).message;
    } finally {
      agentSaveButton.disabled = entitiesStatus !== "ready";
    }
  }

  async function loadSapStatus() {
    if (sapConnection) {
      updateSapPullButton();
      return;
    }
    sapStatus().textContent = "Checking the SAP Business One connection\u2026";
    try {
      const response = await fetch("/api/connectors/sap/status", { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        sapStatus().textContent = body.error || "The SAP Business One connection is not available to your account.";
        sapConnection = { configured: false };
      } else {
        sapConnection = body;
        sapStatus().textContent = body.configured
          ? `Connection: ${body.connectionName}. Choose the reporting month, then pull.`
          : `SAP Business One is not configured: ${(body.problems || []).join(" ")}`;
      }
    } catch {
      sapStatus().textContent = "Could not check the SAP Business One connection.";
      sapConnection = null;
    }
    updateSapPullButton();
  }

  function updateSapPullButton() {
    const journal = DatSapJournals.isJournalReport(reportType.value);
    const supported = journal || Boolean(DatSapWithholding.PULL_REPORTS[reportType.value]);
    sapBranchField().classList.toggle("hidden", !journal);
    const branchChosen = !journal || sapBranchSelect.value !== "choose";
    sapPullButton.disabled = !(sapConnection && sapConnection.configured && presentElement(sapPeriod, "#sap-pull-period").value && supported && branchChosen);
    if (journal && sapConnection && sapConnection.configured) loadSapBranches();
    if (sapConnection && sapConnection.configured && reportType.value && !supported) {
      const available = [...Object.keys(DatSapWithholding.PULL_REPORTS), ...Object.keys(DatSapJournals.JOURNAL_PULL_REPORTS)];
      sapStatus().textContent = `SAP pulls are available for ${available.join(", ")} only. Choose another source mode for ${reportType.value}.`;
    }
  }

  // Lists the SAP branches once, for the SJ/PJ branch picker.
  async function loadSapBranches() {
    if (sapBranchesLoaded) return;
    sapBranchesLoaded = true;
    try {
      const response = await fetch("/api/connectors/sap/branches", { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || !Array.isArray(body.branches)) {
        sapBranchesLoaded = false;
        sapStatus().textContent = (body && body.error) || "Could not load the SAP branches.";
        return;
      }
      const options = [new Option("Choose a SAP branch\u2026", "choose")];
      for (const branch of body.branches as SapBranch[]) {
        if (String(branch.Disabled ?? "") === "tYES") continue;
        options.push(new Option(`${branch.BPLName ?? "Branch"} (${branch.BPLID})`, String(branch.BPLID)));
      }
      options.push(new Option("No branches (single-branch company)", ""));
      sapBranchSelect.replaceChildren(...options);
      updateSapPullButton();
    } catch {
      sapBranchesLoaded = false;
      sapStatus().textContent = "Could not load the SAP branches.";
    }
  }

  // Source-to-DAT reconciliation for either kind of SAP pull.
  function reconcileSap(adapted: SapSource, result: BuildDatResult): string[] {
    return "branchCode" in adapted
      ? DatSapJournals.reconcileDat(adapted, result, agentInputs.branch.value.trim())
      : DatSapWithholding.reconcileDat(adapted, result);
  }

  function describeSapReconciliation(adapted: SapSource, withTotals: boolean): string {
    const rec = adapted.reconciliation;
    if (!rec || !rec.matches) return "";
    if ("totals" in rec) {
      return ` ${rec.includedDocuments} SAP invoice(s) written as ${rec.detailRows} row(s)${withTotals ? `: gross ${rec.totals.gross}, VAT ${rec.totals.vat}, net ${rec.totals.net}` : ""}.`;
    }
    return ` ${rec.includedDocuments} SAP document(s), ${rec.withholdingLines} withholding line(s) consolidated into ${rec.detailRows} row(s)${withTotals ? `: income ${rec.totalIncome}, tax withheld ${rec.totalWithheld}` : ""}.`;
  }

  async function pullFromSap() {
    clearResult();
    resetLoadedFile();
    updateReadyState();
    sapPullButton.disabled = true;
    const period = presentElement(sapPeriod, "#sap-pull-period").value;
    const journal = DatSapJournals.isJournalReport(reportType.value);
    // "" is a company without SAP branches; "choose" never reaches here (button disabled).
    const sapBranch = journal && sapBranchSelect.value !== "" ? Number(sapBranchSelect.value) : null;
    const plan = journal
      ? DatSapJournals.journalPullPlan(reportType.value, period, sapBranch)
      : DatSapWithholding.pullPlan(reportType.value, period);
    if (plan.errors.length) {
      showError(plan.errors.join("\n"));
      updateSapPullButton();
      return;
    }
    // Casts: a plan without errors is the full PullPlanOk.
    fileStatus().textContent = `Pulling ${reportType.value} documents for ${(plan as PullPlanOk | JournalPullPlanOk).from} to ${(plan as PullPlanOk | JournalPullPlanOk).to}\u2026`;
    try {
      const response = await fetch("/api/connectors/sap/pull", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(journal ? { reportType: reportType.value, period, sapBranch } : { reportType: reportType.value, period })
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body) {
        fileStatus().textContent = "SAP pull failed; no data was loaded";
        showError((body && body.error) || `The SAP pull failed (HTTP ${response.status}).`);
        return;
      }
      sapPull = body;
      selectedFile = { name: `${body.connection.name} pull` };
      const documentCount = body.listings.reduce((sum: number, listing: { documents: unknown[] }) => sum + listing.documents.length, 0);
      fileStatus().textContent = `${body.connection.name} \u00b7 ${body.from} to ${body.to} \u00b7 ${documentCount} ${journal ? "invoice(s)" : "document(s) with withholding tax"}`;
      if (periodInput.value !== period) {
        periodInput.value = period;
      }
      renderWorksheet();
      updateReadyState();
    } catch (error) {
      fileStatus().textContent = "SAP pull failed; no data was loaded";
      showError(`Unable to reach the converter server: ${(error as Error).message}`);
    } finally {
      updateSapPullButton();
    }
  }

  function renderSapDocuments(adapted: SapSource) {
    sapDocumentsTable.replaceChildren();
    const documents = adapted.documents || [];
    sapDocuments().classList.toggle("hidden", !documents.length);
    if (!documents.length) return;

    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    const journalPull = sapPull?.kind === "journal";
    for (const label of ["Include", "Document", "Date", "Business partner", "TIN", journalPull ? "Net" : "Withheld", "Issues"]) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      headRow.append(cell);
    }
    head.append(headRow);

    const body = document.createElement("tbody");
    for (const item of documents) {
      const row = document.createElement("tr");
      row.classList.toggle("is-excluded", !item.included);
      const includeCell = document.createElement("td");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = item.included;
      checkbox.dataset.documentKey = item.key;
      checkbox.setAttribute("aria-label", `Include ${item.label}`);
      includeCell.append(checkbox);
      row.append(includeCell);
      for (const value of [item.label, item.docDate, item.cardName, item.tin, "net" in item ? item.net : item.withheld]) {
        const cell = document.createElement("td");
        cell.textContent = value || "";
        row.append(cell);
      }
      const issues = document.createElement("td");
      issues.className = "sap-issues";
      issues.textContent = item.issues.join(" ");
      row.append(issues);
      body.append(row);
    }
    sapDocumentsTable.append(head, body);

    const excludedCount = documents.filter((item) => !item.included).length;
    const issueCount = documents.filter((item) => item.included && item.issues.length).length;
    sapDocumentsSummary().textContent = `${documents.length} document(s) \u00b7 ${excludedCount} excluded \u00b7 ${issueCount} included document(s) with issues. Untick a document to exclude it.`;
  }

  // ---------------------------------------------------------------------
  // Pre-flight review (step 4): a dry run of the same buildDat call that
  // conversion makes. Nothing is downloaded and nothing is audited here.
  // ---------------------------------------------------------------------

  function isNonBlankRow(row: unknown) {
    return Array.isArray(row) && row.some((value) => value !== null && value !== undefined && String(value).trim() !== "");
  }

  function runPreflight() {
    preflight = null;
    if (!source || !source.headers.length) {
      renderPreflight();
      return;
    }

    const result = buildOutput(source, false);

    const errors = [...(source.blockingErrors || [])];
    // A SAP source that already explains why it has no rows (for
    // example "SAP returned no documents") makes the converter's generic
    // worksheet message redundant and misleading.
    const sourceExplainsNoRows = source.rows.length === 0 && errors.length > 0 &&
      sourceMode === "sap-pull";
    for (const error of result.errors) {
      if (sourceExplainsNoRows && error === NO_DETAIL_ROWS_ERROR) continue;
      if (!errors.includes(error)) errors.push(error);
    }
    if (!errors.length && source.sapAdapted) {
      for (const problem of reconcileSap(source.sapAdapted, result)) {
        errors.push(`SAP reconciliation: ${problem}`);
      }
    }

    const parsed = DatUiHelpers.parseConverterErrors(errors);
    const entries: PreflightEntry[] = [];
    source.rows.forEach((row, index) => {
      if (isNonBlankRow(row)) {
        // Invariant: runPreflight returned early when source was null; nothing reassigns it during forEach.
        const rowNumbers = source!.rowNumbers || [];
        entries.push({ rowNumber: rowNumbers[index] ?? index + 2, values: row });
      }
    });
    const errorRowSet = new Set(parsed.rows.keys());
    const rowsWithErrors = entries.filter((entry) => errorRowSet.has(entry.rowNumber)).length;
    preflight = { result, parsed, errorCount: parsed.total, entries, errorRowSet, rowsWithErrors };
    renderNotices(preflightNotices, result.notices);
    renderPreflight();
  }

  function renderPreflight() {
    renderPreflightCards();
    renderGrid();
    renderIssues();
  }

  function renderPreflightCards() {
    statTotals().replaceChildren();
    if (!preflight) {
      statTotalRows().textContent = "0";
      statValidRecords().textContent = "0";
      statErrors().textContent = "0";
      statErrorsCard().classList.remove("has-errors");
      gridErrorRows().textContent = "0";
      return;
    }

    const { entries, parsed, errorCount, rowsWithErrors, result } = preflight;
    statTotalRows().textContent = entries.length.toLocaleString();
    if (parsed.general.length) {
      statValidRecords().textContent = "—";
      statValidCaption().textContent = "Valid Records · fix general issues first";
    } else {
      statValidRecords().textContent = (entries.length - rowsWithErrors).toLocaleString();
      statValidCaption().textContent = "Valid Records";
    }
    statErrors().textContent = errorCount.toLocaleString();
    statErrorsCard().classList.toggle("has-errors", errorCount > 0);
    gridErrorRows().textContent = rowsWithErrors.toLocaleString();

    const totals = errorCount === 0 ? DatUiHelpers.extractTotals(result.summary) : [];
    if (totals.length) {
      for (const total of totals) {
        const row = document.createElement("div");
        const term = document.createElement("dt");
        const value = document.createElement("dd");
        term.textContent = `Total ${total.label}`;
        value.textContent = total.value;
        row.append(term, value);
        statTotals().append(row);
      }
      statTotalsCaption().textContent = "Control Totals";
    } else {
      const empty = document.createElement("div");
      empty.className = "stat-totals-empty";
      empty.textContent = "—";
      statTotals().append(empty);
      statTotalsCaption().textContent = errorCount > 0
        ? "Control Totals · available once errors are fixed"
        : "Control Totals";
    }
  }

  function filteredEntries() {
    if (!preflight) return [];
    // Invariant: preflight was checked just above and is not reassigned while filter runs.
    return gridFilter === "errors"
      ? preflight.entries.filter((entry) => preflight!.errorRowSet.has(entry.rowNumber))
      : preflight.entries;
  }

  function formatCell(value: unknown) {
    return value instanceof Date ? value.toLocaleDateString() : String(value ?? "");
  }

  function renderGrid() {
    previewTable().replaceChildren();
    if (!preflight || !source) {
      gridPageLabel().textContent = "Page 1 of 1";
      gridPrev.disabled = true;
      gridNext.disabled = true;
      return;
    }

    const list = filteredEntries();
    const pageCount = Math.max(1, Math.ceil(list.length / GRID_PAGE_SIZE));
    gridPage = Math.min(Math.max(gridPage, 0), pageCount - 1);

    const head = document.createElement("thead");
    const headerRow = document.createElement("tr");
    const numberHeader = document.createElement("th");
    numberHeader.scope = "col";
    numberHeader.className = "row-number";
    numberHeader.textContent = "Row";
    headerRow.append(numberHeader);
    source.headers.forEach((header) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = header || "(blank)";
      headerRow.append(cell);
    });
    head.append(headerRow);

    const body = document.createElement("tbody");
    const pageEntries = list.slice(gridPage * GRID_PAGE_SIZE, (gridPage + 1) * GRID_PAGE_SIZE);
    if (!pageEntries.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = source.headers.length + 1;
      cell.className = "grid-empty";
      cell.textContent = gridFilter === "errors" ? "No rows have errors." : "No data rows found in this source.";
      row.append(cell);
      body.append(row);
    }

    for (const entry of pageEntries) {
      const row = document.createElement("tr");
      row.dataset.row = String(entry.rowNumber);
      const rowErrors = preflight.parsed.rows.get(entry.rowNumber) || [];
      const cellErrors = new Map();
      for (const error of rowErrors) {
        const column = DatUiHelpers.resolveErrorColumn(error.message, preflight.result.columns);
        if (column >= 0) {
          if (!cellErrors.has(column)) cellErrors.set(column, []);
          cellErrors.get(column).push(error.message);
        }
      }

      const numberCell = document.createElement("td");
      numberCell.className = "row-number";
      numberCell.textContent = String(entry.rowNumber);
      if (rowErrors.length) {
        row.classList.add("has-error");
        numberCell.title = rowErrors.map((error) => error.message).join("\n");
      }
      row.append(numberCell);

      source.headers.forEach((_, index) => {
        const cell = document.createElement("td");
        const text = formatCell(entry.values[index]);
        cell.textContent = text;
        if (cellErrors.has(index)) {
          cell.classList.add("cell-error");
          cell.title = cellErrors.get(index).join("\n");
        } else if (text) {
          cell.title = text;
        }
        row.append(cell);
      });
      body.append(row);
    }

    previewTable().append(head, body);
    gridPageLabel().textContent = `Page ${gridPage + 1} of ${pageCount} · ${list.length.toLocaleString()} row(s)`;
    gridPrev.disabled = gridPage === 0;
    gridNext.disabled = gridPage >= pageCount - 1;
  }

  function renderIssues() {
    issuesList.replaceChildren();
    const count = preflight ? preflight.errorCount : 0;
    issuesCount().textContent = count.toLocaleString();
    issuesCount().classList.toggle("pill-red", count > 0);
    issuesCount().classList.toggle("pill-green", Boolean(preflight) && count === 0);
    if (!preflight) return;

    if (count === 0) {
      const item = document.createElement("li");
      item.className = "issues-empty";
      item.textContent = `No issues found. The ${outputNoun()} is ready to generate.`;
      issuesList.append(item);
      return;
    }

    for (const message of preflight.parsed.general) {
      const item = document.createElement("li");
      const content = document.createElement("div");
      content.className = "issue-item";
      const tag = document.createElement("span");
      tag.className = "issue-tag is-general";
      tag.textContent = "General";
      const text = document.createElement("span");
      text.textContent = message;
      content.append(tag, text);
      item.append(content);
      issuesList.append(item);
    }

    const rowNumbers = [...preflight.parsed.rows.keys()].sort((left, right) => left - right);
    for (const rowNumber of rowNumbers) {
      // Invariant: rowNumber is one of this map's own keys.
      for (const error of preflight.parsed.rows.get(rowNumber)!) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "issue-item";
        button.dataset.jumpRow = String(rowNumber);
        const tag = document.createElement("span");
        tag.className = "issue-tag";
        tag.textContent = `Row ${rowNumber}`;
        const text = document.createElement("span");
        text.textContent = error.message;
        button.append(tag, text);
        item.append(button);
        issuesList.append(item);
      }
    }
  }

  function jumpToRow(rowNumber: number) {
    if (!preflight) return;
    let index = filteredEntries().findIndex((entry) => entry.rowNumber === rowNumber);
    if (index < 0 && gridFilter !== "all") {
      gridFilter = "all";
      gridFilterButtons.forEach((item) => item.classList.toggle("is-active", item.dataset.gridFilter === "all"));
      index = filteredEntries().findIndex((entry) => entry.rowNumber === rowNumber);
    }
    if (index < 0) return;
    gridPage = Math.floor(index / GRID_PAGE_SIZE);
    renderGrid();
    const row = previewTable().querySelector(`tr[data-row="${rowNumber}"]`);
    if (row) {
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      row.classList.add("is-flash");
      setTimeout(() => row.classList.remove("is-flash"), 1300);
    }
  }

  // Records one FAILED audit entry when the operator leaves pre-flight with
  // errors still flagged. Metadata and counts only — no taxpayer data.
  function logBlockedAttempt() {
    if (!preflight || preflight.errorCount === 0 || preflightLogged) return;
    if (!/^\d{4}-\d{2}$/.test(periodInput.value)) return;
    preflightLogged = true;
    const validRecords = preflight.parsed.general.length
      ? 0
      : preflight.entries.length - preflight.rowsWithErrors;
    postConversion(attemptBase("BLOCKED", "PREFLIGHT_VALIDATION", {
      totalRows: preflight.entries.length,
      validRecords,
      errorCount: preflight.errorCount
    })).then(refreshHistoryViews).catch(() => {});
  }

  // ---------------------------------------------------------------------
  // Export & delivery center (step 5)
  // ---------------------------------------------------------------------

  function selectedReportTitle() {
    const checked = reportTypeChoices.find((choice) => choice.checked);
    const title = checked && presentElement(checked.closest(".report-option"), ".report-option").querySelector("strong");
    return title ? title.textContent.trim() : "";
  }

  function formatPeriod(value: string) {
    const match = /^(\d{4})-(\d{2})$/.exec(value || "");
    return match ? `${match[2]}/${match[1]}` : value || "";
  }

  function reconciliationText(result: BuildDatResult) {
    // Invariant: only buildExportRecord calls this, from convertWorkbook after its
    // source check, so source! below is safe.
    const sourceRows = DatUiHelpers.countNonBlankRows(source!.rows);
    const parts = [
      sourceRows === result.detailCount
        ? `Source records (${sourceRows}) match ${outputRecords()} (${result.detailCount}).`
        : `Source records (${sourceRows}) differ from ${outputRecords()} (${result.detailCount}); review before filing.`
    ];
    if (source!.reconciliation && source!.reconciliation.matches) {
      parts.push(`Grand Total reconciled: income ${source!.reconciliation.reportIncome}, tax withheld ${source!.reconciliation.reportWithheld}.`);
    }
    if (source!.sapAdapted) {
      const sapText = describeSapReconciliation(source!.sapAdapted, false);
      if (sapText) parts.push(sapText.trim());
    }
    return parts.join(" ");
  }

  function buildExportRecord(result: BuildDatResult, bytes: number, saved: PresentedRecord | undefined) {
    const user = DatAuth && DatAuth.getCurrentUser ? DatAuth.getCurrentUser() : null;
    return {
      generatedAt: new Date().toISOString(),
      operator: user ? user.name : "",
      reportType: reportType.value,
      reportTitle: selectedReportTitle(),
      period: formatPeriod(periodInput.value),
      sourceMode,
      sourceName: selectedFile ? selectedFile.name : "",
      sheetName: source ? source.sheetName : "",
      filename: result.filename,
      // Invariant: only convertWorkbook calls this, after checking that source is set.
      sourceRows: DatUiHelpers.countNonBlankRows(source!.rows),
      detailCount: result.detailCount,
      summary: result.summary,
      reconciliation: reconciliationText(result),
      bytes,
      conversionId: saved ? saved.id : "",
      docControlNo: saved ? saved.docControlNo : "",
      datSha256: saved && saved.datFile ? saved.datFile.sha256 : ""
    };
  }

  function renderExportFacts(record: NonNullable<typeof lastExport>) {
    exportFacts().replaceChildren();
    const facts: Array<[string, string]> = [
      ["Report", `${record.reportType} · ${record.reportTitle}`],
      ["Return period", record.period],
      [isWorksheetOutput() ? "Payee records" : "DAT detail records", String(record.detailCount)],
      ["Source records", String(record.sourceRows)],
      ["File size", `${record.bytes.toLocaleString()} bytes`],
      ["Line endings", isWorksheetOutput() ? "Not applicable (Excel)" : "CRLF"],
      ["Doc Control No.", record.docControlNo || "-"],
      ["SHA-256", record.datSha256 || "-"],
      ["Source", record.sourceName]
    ];
    for (const [label, value] of facts) {
      const wrap = document.createElement("div");
      const term = document.createElement("dt");
      const detail = document.createElement("dd");
      term.textContent = label;
      detail.textContent = value;
      wrap.append(term, detail);
      exportFacts().append(wrap);
    }
  }

  function summaryRows() {
    return [["Field", "Value"], ...DatUiHelpers.buildReconciliationRows(lastExport)];
  }

  function summaryBaseName() {
    // Invariant: its callers return early when lastExport is null.
    return `${lastExport!.filename.replace(/\.(DAT|xlsx)$/i, "")}-reconciliation`;
  }

  function downloadSummaryCsv() {
    if (!lastExport) return;
    const blob = new Blob([DatUiHelpers.toCsv(summaryRows())], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${summaryBaseName()}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadSummaryXlsx() {
    if (!lastExport) return;
    const sheet = XLSX.utils.aoa_to_sheet(summaryRows());
    sheet["!cols"] = [{ wch: 34 }, { wch: 90 }];
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, "Reconciliation");
    XLSX.writeFile(book, `${summaryBaseName()}.xlsx`);
  }

  function printSummary() {
    if (!lastExport) return;
    reconciliationPrint().replaceChildren();
    const title = document.createElement("h1");
    title.textContent = isWorksheetOutput() ? "Worksheet Reconciliation Summary" : "DAT Reconciliation Summary";
    const subtitle = document.createElement("p");
    subtitle.textContent = `${lastExport.filename} · generated ${new Date(lastExport.generatedAt).toLocaleString()}`;
    const table = document.createElement("table");
    const body = document.createElement("tbody");
    // Cast: buildReconciliationRows returns [label, value] pairs (typed string[][]).
    for (const [label, value] of DatUiHelpers.buildReconciliationRows(lastExport) as Array<[string, string]>) {
      const row = document.createElement("tr");
      const head = document.createElement("th");
      const cell = document.createElement("td");
      head.scope = "row";
      head.textContent = label;
      cell.textContent = value;
      row.append(head, cell);
      body.append(row);
    }
    table.append(body);
    reconciliationPrint().append(title, subtitle, table);
    document.body.classList.add("printing-summary");
    window.addEventListener("afterprint", () => {
      document.body.classList.remove("printing-summary");
    }, { once: true });
    window.print();
  }

