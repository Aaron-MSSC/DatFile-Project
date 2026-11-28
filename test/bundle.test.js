import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "../server/server.js";

const root = path.resolve(import.meta.dirname, "..");

test("bundle exists, is under 600 KB, and does not embed SheetJS", () => {
  const bundle = path.join(root, "public", "build", "app.js");
  assert.ok(fs.existsSync(bundle), `${bundle} is missing; run npm run build:client`);
  assert.ok(fs.statSync(bundle).size < 600_000);
  assert.doesNotMatch(fs.readFileSync(bundle, "utf8"), /SheetJS/);
});

test("client sources have no window.Dat globals", () => {
  const clientDir = path.join(root, "client");
  assert.ok(fs.existsSync(clientDir), `${clientDir} is missing`);
  const offenders = [];
  for (const entry of fs.readdirSync(clientDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
      if (/window\.Dat/.test(line)) offenders.push(`${path.relative(root, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("schemas resolve when cwd is not the project root", async (t) => {
  const cwd = process.cwd();
  process.chdir(os.tmpdir());
  t.after(() => process.chdir(cwd));

  const server = createServer({});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/schemas/2550M.schema.json`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).properties.formType.const, "2550M");
});
