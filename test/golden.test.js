const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildDat } = require("../converter");

const fixtureDir = path.join(__dirname, "golden", "fixtures");
const expectedDir = path.join(__dirname, "golden", "expected");

for (const file of fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".json")).sort()) {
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
