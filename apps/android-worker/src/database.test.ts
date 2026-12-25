import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createImportDatabase } from "./database.js";

async function withDatabase(run: (database: ReturnType<typeof createImportDatabase>) => Promise<void> | void) {
  const directory = await mkdtemp(join(tmpdir(), "fairth-database-"));
  const database = createImportDatabase(directory);
  try {
    await run(database);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const hash = (digit: string) => digit.repeat(64);

describe("import database", () => {
  test("lists imports newest first in stable pages, optionally by status", () => withDatabase(async (database) => {
    for (const digit of ["1", "2", "3", "4", "5"]) {
      database.begin(hash(digit), `/incoming/ready/${digit}.jpg`, `IMG_${digit}.jpg`);
      if (digit === "2" || digit === "4") database.failure(hash(digit), `adb failed for ${digit}`, Date.now() + 60_000);
      else database.success(hash(digit));
      await Bun.sleep(2);
    }

    const first = database.list({ limit: 2 });
    expect(first.imports.map((entry) => entry.filename)).toEqual(["IMG_5.jpg", "IMG_4.jpg"]);
    expect(first.nextCursor).toBeDefined();
    const second = database.list({ limit: 2, cursor: first.nextCursor });
    expect(second.imports.map((entry) => entry.filename)).toEqual(["IMG_3.jpg", "IMG_2.jpg"]);
    const last = database.list({ limit: 2, cursor: second.nextCursor });
    expect(last.imports.map((entry) => entry.filename)).toEqual(["IMG_1.jpg"]);
    expect(last.nextCursor).toBeUndefined();

    const failed = database.list({ limit: 10, status: "failed" });
    expect(failed.imports.map((entry) => entry.sha256)).toEqual([hash("4"), hash("2")]);
    expect(failed.imports[0]).toMatchObject({ status: "failed", error: "adb failed for 4", attempts: 1 });
    expect(failed.imports[0]?.nextAttemptAt).toBeDefined();
    expect(() => database.list({ limit: 1, cursor: "not-a-cursor" })).toThrow("cursor is not valid");
    expect(database.list({ limit: 10, sha256: hash("3") }).imports.map((entry) => entry.filename)).toEqual(["IMG_3.jpg"]);
  }));

  test("retries failed imports immediately, one or all, even past the retry limit", () => withDatabase((database) => {
    for (const digit of ["1", "2", "3"]) {
      database.begin(hash(digit), `/incoming/ready/${digit}.jpg`, `IMG_${digit}.jpg`);
      database.begin(hash(digit), `/incoming/ready/${digit}.jpg`, `IMG_${digit}.jpg`);
      database.failure(hash(digit), "adb failed", Date.now() + 60_000);
    }
    database.success(hash("3"));

    expect(database.retryFailed(hash("1"))).toBe(1);
    expect(database.find(hash("1"))).toMatchObject({ status: "failed", attempts: 0, nextAttemptAt: 0 });
    expect(database.find(hash("2"))).toMatchObject({ attempts: 2 });
    expect(database.retryFailed()).toBe(2);
    expect(database.find(hash("2"))).toMatchObject({ attempts: 0, nextAttemptAt: 0 });
    expect(database.find(hash("3"))).toMatchObject({ status: "imported", attempts: 2 });
  }));

  test("counts a duplicate without changing the original import", () => withDatabase((database) => {
    database.begin(hash("1"), "/incoming/ready/1.jpg", "IMG_1.jpg");
    database.success(hash("1"));
    const imported = database.find(hash("1"));

    database.duplicate(hash("1"));

    expect(database.find(hash("1"))).toEqual(imported);
    expect(database.counts()).toEqual({ pending: 0, imported: 1, failed: 0, duplicate: 1 });
    expect(database.list({ limit: 10, status: "imported" }).imports).toHaveLength(1);
    expect(database.list({ limit: 10, status: "duplicate" }).imports).toHaveLength(1);
  }));

  test("upgrades history whose duplicates replaced the imported status", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fairth-database-"));
    try {
      const old = new Database(join(directory, "importer.sqlite"), { create: true });
      old.exec(`
        CREATE TABLE imports (
          hash TEXT PRIMARY KEY, source_path TEXT NOT NULL, filename TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'imported', 'failed', 'duplicate')),
          attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          error TEXT, imported_at TEXT, updated_at TEXT NOT NULL
        );
        INSERT INTO imports VALUES ('${hash("1")}', '/1.jpg', '1.jpg', 'imported', 1, 0, NULL, '2026-01-01', '2026-01-01');
        INSERT INTO imports VALUES ('${hash("2")}', '/2.jpg', '2.jpg', 'duplicate', 1, 0, NULL, '2026-01-02', '2026-01-02');
      `);
      old.close();

      for (let open = 0; open < 2; open += 1) {
        const database = createImportDatabase(directory);
        expect(database.counts()).toEqual({ pending: 0, imported: 2, failed: 0, duplicate: 1 });
        expect(database.find(hash("2"))).toMatchObject({ status: "imported", importedAt: "2026-01-02" });
        database.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
