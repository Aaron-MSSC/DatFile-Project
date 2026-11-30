// Conversion history client calls shared by the wizard (app.ts) and the
// Batch Conversion screen (batch-client.ts). Phase 8.1: a successful
// conversion's record is saved before its DAT download is released.
import type { PresentedRecord } from "../server/history.ts";

export async function sha256Hex(buffer: BufferSource): Promise<string> {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error("This browser cannot compute SHA-256 fingerprints. Use a current browser over HTTPS or localhost.");
  }
  const digest = await window.crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function postConversion(payload: Record<string, unknown>): Promise<PresentedRecord> {
  let response;
  try {
    response = await fetch("/api/conversions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload)
    });
  } catch {
    throw new Error("the conversion history could not be reached. Check your connection and try again.");
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error || `the conversion history refused the record (HTTP ${response.status}).`);
  }
  return body.record;
}

/** Control totals from a buildDat summary ("Total income 1,000.00 · ..."), keyed like total_income. */
export function parseControlTotals(summary: string | undefined): Record<string, number> | null {
  if (!summary) return null;
  const totals: Record<string, number> = {};
  // Negative totals occur (e.g. SLSP capital goods adjustments).
  const matches = summary.matchAll(/Total\s+([A-Za-z\s]+?)\s+(-?[\d,]+\.\d{2})/g);
  for (const m of matches) {
    // Invariant: both capture groups are required by the pattern, so they are set on every match.
    const key = m[1]!.trim().toLowerCase().replace(/\s+/g, "_");
    const val = parseFloat(m[2]!.replace(/,/g, ""));
    if (!Number.isNaN(val)) {
      totals[key] = val;
    }
  }
  return Object.keys(totals).length ? totals : null;
}
