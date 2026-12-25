import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { ImportListInput, ImportListPage, ImportProgress } from "@fairth/android-rpc";

export type ImportRecord = Readonly<{
  hash: string;
  sourcePath: string;
  filename: string;
  status: "pending" | "imported" | "failed";
  attempts: number;
  nextAttemptAt: number;
  error?: string;
  importedAt?: string;
  updatedAt?: string;
}>;

function parseRecord(value: unknown): ImportRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = Object.fromEntries(Object.entries(value));
  if (typeof row.hash !== "string" || typeof row.source_path !== "string" || typeof row.filename !== "string") return undefined;
  if (row.status !== "pending" && row.status !== "imported" && row.status !== "failed") return undefined;
  if (typeof row.attempts !== "number" || typeof row.next_attempt_at !== "number") return undefined;
  return {
    hash: row.hash,
    sourcePath: row.source_path,
    filename: row.filename,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    ...(typeof row.error === "string" ? { error: row.error } : {}),
    ...(typeof row.imported_at === "string" ? { importedAt: row.imported_at } : {}),
    ...(typeof row.updated_at === "string" ? { updatedAt: row.updated_at } : {}),
  };
}

export function createImportDatabase(dataDirectory: string) {
  const database = new Database(join(dataDirectory, "importer.sqlite"), { create: true });
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS imports (
      hash TEXT PRIMARY KEY,
      source_path TEXT NOT NULL,
      filename TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'imported', 'failed', 'duplicate')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      imported_at TEXT,
      updated_at TEXT NOT NULL,
      duplicate_count INTEGER NOT NULL DEFAULT 0
    );
  `);
  const hasDuplicateCount = database.prepare("SELECT 1 FROM pragma_table_info('imports') WHERE name = 'duplicate_count'").get() !== null;
  if (!hasDuplicateCount) database.exec("ALTER TABLE imports ADD COLUMN duplicate_count INTEGER NOT NULL DEFAULT 0");
  // Earlier versions replaced the imported status when a duplicate arrived.
  database.exec("UPDATE imports SET status = 'imported', duplicate_count = duplicate_count + 1 WHERE status = 'duplicate'");
  const findStatement = database.prepare("SELECT * FROM imports WHERE hash = ?");
  const beginStatement = database.prepare(`
    INSERT INTO imports (hash, source_path, filename, status, attempts, next_attempt_at, updated_at)
    VALUES (?, ?, ?, 'pending', 1, 0, ?)
    ON CONFLICT(hash) DO UPDATE SET
      source_path = excluded.source_path,
      filename = excluded.filename,
      status = 'pending',
      attempts = imports.attempts + 1,
      error = NULL,
      updated_at = excluded.updated_at
  `);
  const successStatement = database.prepare("UPDATE imports SET status = 'imported', imported_at = ?, error = NULL, updated_at = ? WHERE hash = ?");
  const duplicateStatement = database.prepare("UPDATE imports SET duplicate_count = duplicate_count + 1 WHERE hash = ?");
  const failureStatement = database.prepare("UPDATE imports SET status = 'failed', next_attempt_at = ?, error = ?, updated_at = ? WHERE hash = ?");
  const deferStatement = database.prepare("UPDATE imports SET status = 'failed', attempts = MAX(attempts - 1, 0), next_attempt_at = ?, error = ?, updated_at = ? WHERE hash = ?");
  // Newest first; the cursor is the last row's (updated_at, hash), so pages stay stable while rows change.
  const listStatement = database.prepare(`
    SELECT * FROM imports
    WHERE (?1 IS NULL OR status = ?1 OR (?1 = 'duplicate' AND duplicate_count > 0))
      AND (?5 IS NULL OR hash = ?5)
      AND (?2 IS NULL OR updated_at < ?2 OR (updated_at = ?2 AND hash < ?3))
    ORDER BY updated_at DESC, hash DESC
    LIMIT ?4
  `);
  // Clearing attempts lets the importer retry a file it had given up on after its retry limit.
  const retryStatement = database.prepare(`
    UPDATE imports SET attempts = 0, next_attempt_at = 0, updated_at = ?1
    WHERE status = 'failed' AND (?2 IS NULL OR hash = ?2)
  `);

  function cursorOf(record: ImportRecord): string {
    return Buffer.from(JSON.stringify([record.updatedAt ?? "", record.hash])).toString("base64url");
  }

  function parseCursor(cursor: string | undefined): readonly [string, string] | readonly [null, null] {
    if (cursor === undefined) return [null, null];
    try {
      const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") return [value[0], value[1]];
    } catch {
      // Fall through to the error below.
    }
    throw new Error("The cursor is not valid. Request the first page again without a cursor.");
  }

  return {
    find(hash: string): ImportRecord | undefined {
      return parseRecord(findStatement.get(hash));
    },
    begin(hash: string, sourcePath: string, filename: string): void {
      beginStatement.run(hash, sourcePath, filename, new Date().toISOString());
    },
    success(hash: string): void {
      const now = new Date().toISOString();
      successStatement.run(now, now, hash);
    },
    /** Counts another copy of imported media, leaving the original import as it was. */
    duplicate(hash: string): void {
      duplicateStatement.run(hash);
    },
    failure(hash: string, message: string, nextAttemptAt: number): void {
      failureStatement.run(nextAttemptAt, message, new Date().toISOString(), hash);
    },
    /** Records a failure that was not the file's fault, so the attempt does not count toward the retry limit. */
    defer(hash: string, message: string, nextAttemptAt: number): void {
      deferStatement.run(nextAttemptAt, message, new Date().toISOString(), hash);
    },
    list(input: ImportListInput): ImportListPage {
      const [updatedAt, hash] = parseCursor(input.cursor);
      const rows = listStatement.all(input.status ?? null, updatedAt, hash, input.limit + 1, input.sha256 ?? null)
        .map(parseRecord)
        .filter((record): record is ImportRecord => record !== undefined);
      const page = rows.slice(0, input.limit);
      const last = page.at(-1);
      return {
        imports: page.map((record) => ({
          sha256: record.hash,
          filename: record.filename,
          status: record.status,
          attempts: record.attempts,
          ...(record.error === undefined ? {} : { error: record.error }),
          ...(record.importedAt === undefined ? {} : { importedAt: record.importedAt }),
          ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
          ...(record.status === "failed" && record.nextAttemptAt > 0 ? { nextAttemptAt: new Date(record.nextAttemptAt).toISOString() } : {}),
        })),
        ...(rows.length > input.limit && last !== undefined ? { nextCursor: cursorOf(last) } : {}),
      };
    },
    /** Returns how many failed imports will be retried on the next scan. */
    retryFailed(hash?: string): number {
      return retryStatement.run(new Date().toISOString(), hash ?? null).changes;
    },
    counts(): ImportProgress {
      const rows = database.prepare("SELECT status, COUNT(*) AS count FROM imports GROUP BY status UNION ALL SELECT 'duplicate', COALESCE(SUM(duplicate_count), 0) FROM imports").all();
      const counts: ImportProgress = { pending: 0, imported: 0, failed: 0, duplicate: 0 };
      for (const value of rows) {
        if (typeof value !== "object" || value === null) continue;
        const row = Object.fromEntries(Object.entries(value));
        if (typeof row.count !== "number") continue;
        switch (row.status) {
          case "pending": counts.pending = row.count; break;
          case "imported": counts.imported = row.count; break;
          case "failed": counts.failed = row.count; break;
          case "duplicate": counts.duplicate = row.count; break;
        }
      }
      return counts;
    },
    close(): void { database.close(); },
  };
}

export type ImportDatabase = ReturnType<typeof createImportDatabase>;
