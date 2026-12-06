/* Small helpers shared by the SAP pull modules (withholding, journals). */

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function lastDay(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Exact cents for a decimal SAP amount, or null when it is not numeric.
function toCents(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.sign(number) * Math.round((Math.abs(number) + Number.EPSILON) * 100);
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${pad(absolute % 100)}`;
}

export { formatCents, lastDay, pad, text, toCents };
