import fs from "node:fs";
import path from "node:path";
import type { AtcReferenceEntry } from "../shared/atc-reference.ts";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "Documentation", "regatc.dbf");
const outputPath = path.join(root, "shared", "atc-reference.ts");
const buffer = fs.readFileSync(sourcePath);

const headerLength = buffer.readUInt16LE(8);
const recordLength = buffer.readUInt16LE(10);
const recordCount = buffer.readUInt32LE(4);
const fields: { name: string; length: number }[] = [];

for (let offset = 32; offset < headerLength && buffer[offset] !== 0x0d; offset += 32) {
  const name = buffer.toString("ascii", offset, offset + 11).replace(/\0.*$/, "");
  // Invariant: offset < headerLength and the DBF header lies inside the
  // buffer, so the field-length byte at offset + 16 exists.
  fields.push({ name, length: buffer[offset + 16]! });
}

const entries = new Map<string, AtcReferenceEntry>();
for (let index = 0; index < recordCount; index++) {
  const recordOffset = headerLength + (index * recordLength);
  if (buffer[recordOffset] === 0x2a) continue;

  let fieldOffset = recordOffset + 1;
  const row: Record<string, string> = {};
  for (const field of fields) {
    row[field.name] = buffer
      .toString("ascii", fieldOffset, fieldOffset + field.length)
      .replace(/\0/g, "")
      .trim();
    fieldOffset += field.length;
  }

  const code = row.ATC_CODE;
  if (!code) continue;
  if (!entries.has(code)) {
    entries.set(code, {
      code,
      taxTypes: row.TAX_TYPE ? [row.TAX_TYPE] : [],
      formTypes: row.FORM_TYPE ? [row.FORM_TYPE] : [],
      f1600: row.F1600 === "Y"
    });
  } else {
    // Invariant: the else branch of !entries.has(code), so the entry exists.
    const entry = entries.get(code)!;
    if (row.TAX_TYPE && !entry.taxTypes.includes(row.TAX_TYPE)) {
      entry.taxTypes.push(row.TAX_TYPE);
    }
    if (row.FORM_TYPE && !entry.formTypes.includes(row.FORM_TYPE)) {
      entry.formTypes.push(row.FORM_TYPE);
    }
    entry.f1600 = entry.f1600 || row.F1600 === "Y";
  }
}

const generated = `export type AtcReferenceEntry = { code: string; taxTypes: string[]; formTypes: string[]; f1600: boolean };

export const BIR_ATC_REFERENCE: AtcReferenceEntry[] = ${JSON.stringify([...entries.values()], null, 2)};
`;

fs.writeFileSync(outputPath, generated, "utf8");
console.log(`Generated ${entries.size} unique ATC entries from ${sourcePath}`);
