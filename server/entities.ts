// Saved withholding-agent entities (TIN, branch code, RDO code, registered
// name) used to auto-fill step 3 of the converter. Stored as JSON next to
// users.json / audit.json. Values are never written to logs or the audit trail.
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeEntity, entityKey } from "../shared/agent-autofill.ts";

const MAX_ENTITIES = 500;

type SavedEntity = ReturnType<typeof normalizeEntity>["entity"];
type StoredEntity = SavedEntity & { id: string; updatedAt: string; updatedBy: string | null };
type PublicEntity = SavedEntity & { updatedAt: string };
type UpsertResult = { errors: string[] } | { errors?: undefined; entity: PublicEntity; created: boolean };

class EntityStore {
  filePath: string;
  entities: StoredEntity[];
  writeQueue: Promise<unknown>;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.entities = [];
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let records: unknown;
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
    this.entities = records.filter((record) => record && typeof record === "object") as StoredEntity[];
  }

  list(): PublicEntity[] {
    return this.entities
      .filter((record) => normalizeEntity(record).errors.length === 0)
      .map(({ tin, branch, rdo, name, updatedAt }) => ({ tin, branch, rdo, name, updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name) || entityKey(a).localeCompare(entityKey(b)));
  }

  // Adds or replaces the entity identified by TIN + branch code.
  // Returns { entity, created } or { errors }.
  upsert(input: unknown, userId?: unknown): Promise<UpsertResult> {
    const { entity, errors } = normalizeEntity(input);
    if (errors.length) return Promise.resolve({ errors });

    return this.serialize(async () => {
      const key = entityKey(entity);
      const index = this.entities.findIndex((item) => entityKey(item) === key);
      if (index < 0 && this.entities.length >= MAX_ENTITIES) {
        return { errors: [`No more than ${MAX_ENTITIES} entities can be saved.`] };
      }
      // Non-null: index >= 0 means findIndex matched an existing element.
      const record: StoredEntity = {
        id: index >= 0 ? this.entities[index]!.id : randomUUID(),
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

  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async persist(records: StoredEntity[]): Promise<void> {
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

function createEntityStore(filePath: string): EntityStore {
  return new EntityStore(filePath);
}

export { createEntityStore, EntityStore, MAX_ENTITIES };
export type { StoredEntity, PublicEntity, UpsertResult };
