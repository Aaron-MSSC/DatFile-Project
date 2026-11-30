// Saves the Excel template for one form (Milestones Phase 4). Used by the
// wizard's source step and by the Batch Conversion screen.
import * as DatTemplates from "../shared/templates.ts";

export function hasTemplate(reportType: string): boolean {
  return DatTemplates.TEMPLATE_REPORT_TYPES.includes(reportType);
}

export function downloadTemplate(reportType: string): void {
  const bytes = DatTemplates.buildTemplate(globalThis.XLSX, reportType);
  const blob = new Blob([bytes as BlobPart], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = DatTemplates.templateFilename(reportType);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
