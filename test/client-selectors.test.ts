import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Dynamic (non-literal) selectors cannot be checked statically. Adding a new
// one must be a conscious decision: update this allow-list.
const DYNAMIC_ALLOW_LIST = [
  "client/app.ts: requireElement(`#agent-${key}-error`)",
  "client/app.ts: requireElement(`#agent-${key}-error`)",
  "client/app.ts: requireElement(`#agent-${key}-error`)"
];

interface Scan {
  literals: { file: string; selector: string }[];
  dynamic: string[];
}

function scanSources(): Scan {
  const clientDir = path.join(root, "client");
  const files = readdirSync(clientDir).filter((f) => f.endsWith(".ts") && f !== "dom.ts");
  const call = /\b(requireElement|laterElement)\s*(?:<[^()]*>)?\(\s*([^\n]{0,80})/g;
  const literal = /^(["'])((?:\\.|(?!\1).)*)\1/;
  const scan: Scan = { literals: [], dynamic: [] };
  for (const f of files) {
    const src = readFileSync(path.join(clientDir, f), "utf8");
    for (const m of src.matchAll(call)) {
      const rest = m[2] ?? "";
      const lit = literal.exec(rest);
      if (lit) scan.literals.push({ file: `client/${f}`, selector: lit[2] ?? "" });
      else scan.dynamic.push(`client/${f}: ${m[1]}(${rest.replace(/\).*$/, "")})`);
    }
  }
  return scan;
}

function missingSelectors(html: string, literals: Scan["literals"]): string[] {
  const missing: string[] = [];
  for (const { file, selector } of literals) {
    const id = /^#([A-Za-z][\w-]*)$/.exec(selector);
    if (id) {
      if (!html.includes(`id="${id[1]}"`)) missing.push(`${file}: ${selector}`);
      continue;
    }
    const cls = /^\.([A-Za-z][\w-]*)$/.exec(selector);
    if (cls) {
      if (!new RegExp(`class="[^"]*\\b${cls[1]}\\b`).test(html)) missing.push(`${file}: ${selector}`);
      continue;
    }
    // Any other literal selector shape needs an explicit check here.
    missing.push(`${file}: ${selector} (unsupported selector shape)`);
  }
  return missing;
}

test("every requireElement/laterElement selector exists in index.html", () => {
  const html = readFileSync(process.env.SELECTOR_TEST_HTML ?? path.join(root, "index.html"), "utf8");
  const scan = scanSources();

  assert.ok(scan.literals.length > 20, `expected many literal selectors, found ${scan.literals.length}`);
  assert.deepEqual(scan.dynamic.sort(), [...DYNAMIC_ALLOW_LIST].sort(), "dynamic selector list changed; update the allow-list");
  assert.deepEqual(missingSelectors(html, scan.literals), []);

  // The agent error ids built from the template literal must exist too.
  const keys = [...html.matchAll(/id="agent-([\w-]+)-error"/g)];
  assert.ok(keys.length > 0, "no agent-*-error elements in index.html");

  // Sub-check: the detector really fails when an id is missing from the HTML.
  const first = scan.literals.find((l) => l.selector.startsWith("#"))!;
  const broken = html.replaceAll(`id="${first.selector.slice(1)}"`, 'id="removed"');
  assert.ok(missingSelectors(broken, scan.literals).length > 0, "detector failed to notice a removed id");
});
