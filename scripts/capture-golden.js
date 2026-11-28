// Writes test/golden/expected/<REPORT>.dat from each fixture in test/golden/fixtures.
// Refuses to overwrite an existing .dat unless run with --update.
import fs from "node:fs";
import path from "node:path";
import { buildDat } from "../shared/converter.js";

const update = process.argv.includes("--update");
const fixtureDir = path.join(import.meta.dirname, "..", "test", "golden", "fixtures");
const expectedDir = path.join(import.meta.dirname, "..", "test", "golden", "expected");
let failed = false;

fs.mkdirSync(expectedDir, { recursive: true });
for (const file of fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".json")).sort()) {
  const report = path.basename(file, ".json");
  const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, file), "utf8"));
  const result = buildDat(fixture);
  if (result.errors.length) {
    console.error(`${report}: buildDat returned errors, not writing: ${result.errors.join(" | ")}`);
    failed = true;
    continue;
  }
  if (result.filename !== fixture.expectedFilename) {
    console.error(`${report}: filename ${result.filename} differs from fixture expectedFilename ${fixture.expectedFilename}`);
    failed = true;
    continue;
  }
  const target = path.join(expectedDir, `${report}.dat`);
  if (fs.existsSync(target) && !update) {
    console.error(`${report}: ${path.basename(target)} exists; re-run with --update to overwrite`);
    failed = true;
    continue;
  }
  fs.writeFileSync(target, result.text, "utf8");
  console.log(`${report}: wrote ${path.basename(target)}`);
}
process.exit(failed ? 1 : 0);
