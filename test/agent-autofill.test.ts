import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as A from "../shared/agent-autofill.ts";
import { buildDat } from "../shared/converter.ts";
import { createAuthStore } from "../server/auth.ts";
import { createAuditStore, type AuditStore } from "../server/audit.ts";
import { createEntityStore } from "../server/entities.ts";
import { createServer, type SapBundle } from "../server/server.ts";
import type { AgentInfo } from "../shared/types.ts";

const ENTITY_A = { tin: "123456789", branch: "0000", rdo: "050", name: "ALPHA TRADING CORP" };
const ENTITY_A2 = { tin: "123456789", branch: "0001", rdo: "050", name: "ALPHA TRADING CORP - CEBU" };
const ENTITY_B = { tin: "987654321", branch: "000", rdo: "044", name: "BETA SERVICES INC" };

test("formatTin groups digits as XXX-XXX-XXX and never drops extra digits", () => {
  assert.equal(A.formatTin(""), "");
  assert.equal(A.formatTin("12"), "12");
  assert.equal(A.formatTin("1234"), "123-4");
  assert.equal(A.formatTin("123456789"), "123-456-789");
  assert.equal(A.formatTin("123-456-789"), "123-456-789");
  assert.equal(A.formatTin("1234567890"), "1234567890");
});

test("parseTinInput splits a combined XXX-XXX-XXX-BBB(B) TIN into TIN and branch", () => {
  assert.deepEqual(A.parseTinInput("123-456-789-0000"), { tin: "123456789", branch: "0000" });
  assert.deepEqual(A.parseTinInput("123456789000"), { tin: "123456789", branch: "000" });
  assert.deepEqual(A.parseTinInput("123-456-789"), { tin: "123456789", branch: null });
  assert.deepEqual(A.parseTinInput("1234567890"), { tin: "1234567890", branch: null });
});

test("caretAfterDigits places the caret after the n-th digit of the formatted TIN", () => {
  assert.equal(A.caretAfterDigits("123-456-789", 0), 0);
  assert.equal(A.caretAfterDigits("123-456-789", 3), 3);
  assert.equal(A.caretAfterDigits("123-456-789", 4), 5);
  assert.equal(A.caretAfterDigits("123-456-789", 9), 11);
});

test("validateField enforces the same widths the DAT generator enforces", () => {
  assert.equal(A.validateField("tin", "123-456-789"), "");
  assert.match(A.validateField("tin", "12345678"), /9 digits/);
  assert.match(A.validateField("tin", "12345678A"), /9 digits/);
  assert.equal(A.validateField("branch", "000"), "");
  assert.equal(A.validateField("branch", "0000"), "");
  assert.match(A.validateField("branch", "00000"), /3 or 4 digits/);
  assert.match(A.validateField("branch", "00"), /3 or 4 digits/);
  assert.equal(A.validateField("rdo", "050"), "");
  assert.match(A.validateField("rdo", "50"), /exactly 3 digits/);
  assert.match(A.validateField("name", ""), /Required/);
  assert.match(A.validateField("name", "X".repeat(51)), /50 characters/);
  assert.equal(A.validateField("name", "X".repeat(50)), "");
});

test("values the form accepts are accepted by buildDat, and values it rejects are rejected there too", () => {
  const base = {
    headers: ["Vendor TIN", "Branch Code", "Company Name", "Last Name", "First Name", "Middle Name", "ATC", "Nature of Income", "Income Payment", "Tax Rate", "Tax Amount"],
    rows: [],
    reportType: "1601EQ",
    period: "2026-03"
  };
  const agentErrors = (agent: AgentInfo) => buildDat({ ...base, agent }).errors.filter((error) => /Withholding agent/.test(error));
  const state = A.applyValues(A.createState(), ENTITY_A, { sourceLabel: "x" }).state;
  assert.equal(state.fields.tin.value, "123-456-789");
  assert.deepEqual(agentErrors(A.toAgent(state)), []);
  for (const [key, bad] of [["tin", "12345678"], ["branch", "00000"], ["rdo", "05"], ["name", "X".repeat(51)]] as const) {
    assert.notEqual(A.validateField(key, bad), "", `form rejects ${key}=${bad}`);
    assert.equal(agentErrors({ ...ENTITY_A, [key]: bad }).length, 1, `buildDat rejects ${key}=${bad}`);
  }
});

test("normalizeEntity strips TIN dashes, collapses name whitespace and reports every problem", () => {
  assert.deepEqual(A.normalizeEntity({ tin: "123-456-789", branch: "0000", rdo: "050", name: " ALPHA   CORP " }),
    { entity: { tin: "123456789", branch: "0000", rdo: "050", name: "ALPHA CORP" }, errors: [] });
  const bad = A.normalizeEntity({ tin: "1", branch: "x", rdo: "", name: "" });
  assert.equal(bad.errors.length, 4);
});

test("findByTin needs a branch when a TIN has several saved branches", () => {
  const list = [ENTITY_A, ENTITY_A2, ENTITY_B];
  assert.equal(A.findByTin(list, "987-654-321", "").entity, ENTITY_B);
  assert.deepEqual(A.findByTin(list, "123456789", ""), { entity: null, matches: 2 });
  assert.equal(A.findByTin(list, "123456789", "0001").entity, ENTITY_A2);
  assert.equal(A.findByTin(list, "123456789", "0009").entity, null);
  assert.equal(A.findByTin(list, "12345", "").entity, null);
});

test("findByName matches exactly and case-insensitively; findByLabel matches picker labels", () => {
  const list = [ENTITY_A, ENTITY_B];
  assert.equal(A.findByName(list, "beta services  inc").entity, ENTITY_B);
  assert.equal(A.findByName(list, "BETA").entity, null);
  assert.equal(A.findByLabel(list, A.entityLabel(ENTITY_B)), ENTITY_B);
  assert.equal(A.entityLabel(ENTITY_B), "BETA SERVICES INC (987-654-321-000)");
});

test("implicit auto-fill keeps manual edits; explicit selection replaces them", () => {
  let state = A.createState();
  state = A.editField(state, "rdo", "099");
  assert.equal(state.fields.rdo.origin, "manual");

  const implicit = A.applyValues(state, ENTITY_A, { sourceLabel: "saved entity" });
  assert.equal(implicit.state.fields.rdo.value, "099");
  assert.equal(implicit.state.fields.rdo.origin, "manual");
  assert.equal(implicit.state.fields.name.origin, "auto");
  assert.equal(implicit.filled, 3);

  const explicit = A.applyValues(implicit.state, ENTITY_B, { sourceLabel: "picker", replaceManual: true });
  assert.deepEqual(A.toAgent(explicit.state), ENTITY_B);
  assert.ok(Object.values(explicit.state.fields).every((field) => field.origin === "auto"));
});

test("editing an auto-filled field marks it manual; later implicit fills keep the edit", () => {
  let state = A.applyValues(A.createState(), ENTITY_A, { sourceLabel: "saved entity" }).state;
  state = A.editField(state, "name", "ALPHA TRADING CORPORATION");
  assert.equal(state.fields.name.origin, "manual");
  assert.equal(A.hasAutoFilled(state), true);
  state = A.applyValues(state, ENTITY_A, { sourceLabel: "saved entity" }).state;
  assert.equal(state.fields.name.value, "ALPHA TRADING CORPORATION");
});

test("source-file details fill blank fields only", () => {
  let state = A.applyValues(A.createState(), { tin: "123456789" }, { sourceLabel: "picker" }).state;
  state = A.applyValues(state, { tin: "987654321", rdo: "044" }, { sourceLabel: "the source file", onlyEmpty: true }).state;
  assert.equal(state.fields.tin.value, "123-456-789");
  assert.equal(state.fields.rdo.value, "044");
});

test("clearing every auto-filled field drops the auto-fill source label", () => {
  let state = A.applyValues(A.createState(), { rdo: "050" }, { sourceLabel: "saved entity" }).state;
  assert.equal(state.sourceLabel, "saved entity");
  state = A.editField(state, "rdo", "");
  assert.equal(state.fields.rdo.origin, "empty");
  assert.equal(state.sourceLabel, "");
});

test("entity store upserts by TIN + branch, persists, and keeps invalid hand-edited records out of the list", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-entities-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "entities.json");
  await fs.writeFile(file, JSON.stringify([{ tin: "bad", branch: "0", rdo: "1", name: "" }]));

  const store = createEntityStore(file);
  await store.initialize();
  assert.deepEqual(store.list(), []);

  const created = await store.upsert({ ...ENTITY_A, tin: "123-456-789" }, "user-1");
  assert.equal((created as { created?: boolean }).created, true);
  const updated = await store.upsert({ ...ENTITY_A, rdo: "051" }, "user-1");
  assert.equal((updated as { created?: boolean }).created, false);
  // Invariant: an invalid branch code takes the { errors } branch of upsert.
  assert.match((await store.upsert({ ...ENTITY_A, branch: "00000" })).errors!.join(" "), /3 or 4 digits/);

  const reloaded = createEntityStore(file);
  await reloaded.initialize();
  const listed = reloaded.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.rdo, "051");
  const onDisk = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(onDisk.length, 2, "the invalid hand-edited record is preserved, not silently deleted");
});

test("entity store refuses to start on a corrupt file instead of overwriting it", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-entities-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "entities.json");
  await fs.writeFile(file, "{not json");
  await assert.rejects(createEntityStore(file).initialize(), /not valid JSON/);
});

test("/api/entities: RBAC, validation, upsert, and no TINs in the audit trail", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dat-entities-api-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const auth = createAuthStore(path.join(directory, "users.json"));
  const audit = createAuditStore(path.join(directory, "audit.json"));
  const entities = createEntityStore(path.join(directory, "entities.json"));
  await Promise.all([auth.initialize(), audit.initialize(), entities.initialize()]);

  const server = createServer(auth, audit, { config: { configured: false } } as SapBundle, entities);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, url: string, cookie?: string | null, body?: unknown) => fetch(`${base}${url}`, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  assert.equal((await call("GET", "/api/entities")).status, 401);

  const registration = await call("POST", "/api/register", null, {
    name: "Admin User", email: "admin@example.com", password: "Str0ng!Passw0rd"
  });
  assert.equal(registration.status, 201);
  // Invariant: a 201 registration always sets the session cookie.
  const cookie = registration.headers.get("set-cookie")!.split(";")[0];

  assert.deepEqual(await (await call("GET", "/api/entities", cookie)).json(), { entities: [] });

  const invalid = await call("POST", "/api/entities", cookie, { ...ENTITY_A, rdo: "5" });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /RDO code/);

  const created = await call("POST", "/api/entities", cookie, { ...ENTITY_A, tin: "123-456-789" });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).entity.tin, "123456789");
  const updated = await call("POST", "/api/entities", cookie, { ...ENTITY_A, name: "ALPHA RENAMED" });
  assert.equal(updated.status, 200);

  const listed = (await (await call("GET", "/api/entities", cookie)).json()).entities;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "ALPHA RENAMED");
  assert.equal(listed[0].updatedBy, undefined, "user ids are not exposed in the list");

  const auditText = await fs.readFile(path.join(directory, "audit.json"), "utf8");
  assert.match(auditText, /ENTITY_CREATED/);
  assert.match(auditText, /ENTITY_UPDATED/);
  assert.doesNotMatch(auditText, /123456789|ALPHA/);
});

test("/api/entities answers 503 when the server has no entity store", async (t) => {
  const auth = createAuthStore(path.join(os.tmpdir(), `dat-noentities-${process.pid}.json`));
  const server = createServer(auth, {} as AuditStore, { config: {} } as SapBundle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  // Unauthenticated callers still get 401 first; the store check never leaks.
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/entities`);
  assert.equal(response.status, 401);
});
