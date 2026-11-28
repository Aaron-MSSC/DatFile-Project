// Saved withholding-agent entities (TIN, branch code, RDO code, registered
// name) used to auto-fill step 3 of the converter. Stored as JSON next to
// users.json / audit.json. Values are never written to logs or the audit trail.
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { normalizeEntity, entityKey } = require("./agent-autofill");

const MAX_ENTITIES = 500;

class EntityStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entities = [];
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let contents;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    let records;
    try {
      records = JSON.parse(contents);
    } catch {
      throw new Error(`Saved entity file is not valid JSON: ${this.filePath}`);
    }
    if (!Array.isArray(records)) {
      throw new Error(`Saved entity file must contain a JSON array: ${this.filePath}`);
    }
    // Hand-edited records that fail validation stay in the file untouched but
    // are not offered for auto-fill.
    this.entities = records.filter((record) => record && typeof record === "object");
  }

  list() {
    return this.entities
      .filter((record) => normalizeEntity(record).errors.length === 0)
      .map(({ tin, branch, rdo, name, updatedAt }) => ({ tin, branch, rdo, name, updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name) || entityKey(a).localeCompare(entityKey(b)));
  }

  // Adds or replaces the entity identified by TIN + branch code.
  // Returns { entity, created } or { errors }.
  upsert(input, userId) {
    const { entity, errors } = normalizeEntity(input);
    if (errors.length) return Promise.resolve({ errors });

    return this.serialize(async () => {
      const key = entityKey(entity);
      const index = this.entities.findIndex((item) => entityKey(item) === key);
      if (index < 0 && this.entities.length >= MAX_ENTITIES) {
        return { errors: [`No more than ${MAX_ENTITIES} entities can be saved.`] };
      }
      const record = {
        id: index >= 0 ? this.entities[index].id : randomUUID(),
        ...entity,
        updatedAt: new Date().toISOString(),
        updatedBy: typeof userId === "string" ? userId : null
      };
      const next = [...this.entities];
      if (index >= 0) next[index] = record;
      else next.push(record);
      await this.persist(next);
      this.entities = next;
      const { tin, branch, rdo, name, updatedAt } = record;
      return { entity: { tin, branch, rdo, name, updatedAt }, created: index < 0 };
    });
  }

  serialize(operation) {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async persist(records) {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(records, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.rm(temporaryPath, { force: true });
      throw error;
    }
  }
}

function createEntityStore(filePath) {
  return new EntityStore(filePath);
}

module.exports = { createEntityStore, EntityStore, MAX_ENTITIES };
