import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildDat, LEDGER_COLUMNS, REPORTS, SLSP_REPORTS } from "../shared/converter.ts";

const fixtureDir = path.join(import.meta.dirname, "golden", "fixtures");
const expectedDir = path.join(import.meta.dirname, "golden", "expected");
const fixtureFiles = fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".json")).sort();

test("golden: every report type has a fixture", () => {
  const fixtureTypes = fixtureFiles
    .map((name) => path.basename(name, ".json"))
    .filter((name) => !name.endsWith("-blanks"))
    .sort();
  const reportTypes = [...new Set([...Object.keys(REPORTS), ...Object.keys(LEDGER_COLUMNS), ...Object.keys(SLSP_REPORTS)])].sort();
  assert.deepEqual(fixtureTypes, reportTypes);
});

for (const file of fixtureFiles) {
  const report = path.basename(file, ".json");
  test(`golden: ${report}`, () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, file), "utf8"));
    const result = buildDat(fixture);
    const expectedPath = path.join(expectedDir, `${report}.dat`);

    assert.deepEqual(result.errors, []);
    assert.equal(result.filename, fixture.expectedFilename);
    assert.equal(result.text, fs.readFileSync(expectedPath, "utf8"));
    assert.equal(/(^|[^\r])\n/.test(result.text), false);
    assert.equal(result.text.replace(/\r\n$/, "").split("\r\n").includes(""), false);
  });
}
