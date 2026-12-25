import { randomUUID } from "node:crypto";
import { mkdir, rename, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ReturnTypeAdb } from "./types.js";
import type { Config } from "./config.js";
import type { ImportDatabase } from "./database.js";
import { readImportMetadata } from "./manifest.js";
import { createStableScanner, isUnchanged, type Candidate } from "./scanner.js";

export type ImporterState = {
  running: boolean;
  lastScanAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
};

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function archive(config: Config, sourcePath: string): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  const directory = join(config.incomingRoot, "archive", date);
  await mkdir(directory, { recursive: true });
  const destination = join(directory, `${Date.now()}-${randomUUID()}-${basename(sourcePath)}`);
  await rename(sourcePath, destination);
  const manifest = `${sourcePath}.upload.json`;
  if (await exists(manifest)) await rename(manifest, `${destination}.upload.json`);
}

function retryDelay(attempts: number): number {
  return Math.min(60 * 60_000, 5_000 * (2 ** Math.min(attempts, 9)));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown importer failure";
}

const ANDROID_UNAVAILABLE = "Android is not reachable or has not finished booting. Queued media is kept, and imports resume when Android is ready.";

export function createImporter(config: Config, database: ImportDatabase, adb: Pick<ReturnTypeAdb, "health" | "importMedia">, state: ImporterState) {
  const scanner = createStableScanner(config);
  // Paths whose last attempt ended with Android offline, least recently tried first.
  const deferred = new Set<string>();

  /** Puts deferred files last and rotates them, so one that takes Android down cannot starve the rest. */
  function inTurn(candidates: readonly Candidate[]): Candidate[] {
    const present = new Set(candidates.map((candidate) => candidate.path));
    for (const path of deferred) if (!present.has(path)) deferred.delete(path);
    const order = [...deferred];
    return [...candidates].sort((left, right) => order.indexOf(left.path) - order.indexOf(right.path));
  }

  async function androidReady(): Promise<boolean> {
    const health = await adb.health();
    return health.connected && health.booted;
  }

  // At the retry limit there is no next attempt to announce.
  function nextAttemptAt(attempt: number): number {
    return attempt >= config.maxRetries ? 0 : Date.now() + retryDelay(attempt);
  }

  /** `ready` checks Android at most once per cycle; `lost` stops further imports in this cycle. */
  async function processCandidate(candidate: Candidate, android: Readonly<{ ready: () => Promise<boolean>; lost: () => void }>): Promise<void> {
    const hash = await scanner.digest(candidate);
    // The next scan sees the change and restarts the stability wait.
    if (hash === undefined) return;
    const existing = database.find(hash);
    if (existing?.status === "imported") {
      await archive(config, candidate.path);
      database.duplicate(hash);
      scanner.forget(candidate.path);
      console.log(JSON.stringify({ level: "info", event: "duplicate_archived", path: candidate.path, hash }));
      return;
    }
    // A pending row here was interrupted by a worker stop, so it gets another attempt even at the limit.
    if (existing?.status === "failed" && existing.attempts >= config.maxRetries) return;
    if (existing !== undefined && existing.nextAttemptAt > Date.now()) return;

    const metadata = await readImportMetadata(candidate.path, hash, candidate.mtimeMs);
    if (!metadata.ok) {
      const filename = basename(candidate.path);
      database.begin(hash, candidate.path, filename);
      database.failure(hash, metadata.message, nextAttemptAt(database.find(hash)?.attempts ?? 1));
      state.lastError = metadata.message;
      console.error(JSON.stringify({ level: "error", event: "manifest_invalid", path: candidate.path, hash, message: metadata.message }));
      return;
    }
    if (!await android.ready()) {
      state.lastError = ANDROID_UNAVAILABLE;
      return;
    }
    const filename = metadata.value.remoteFilename;
    database.begin(hash, candidate.path, filename);
    const attempt = (database.find(hash)?.attempts ?? 1);
    const result = await adb.importMedia(candidate.path, filename, metadata.value.capturedAtMs, hash);
    if (result.ok) {
      deferred.delete(candidate.path);
      database.success(hash);
      // Media that replaced the file during the import stays queued under its own digest.
      if (await isUnchanged(candidate)) {
        await archive(config, candidate.path);
        scanner.forget(candidate.path);
      }
      state.lastSuccessAt = new Date().toISOString();
      delete state.lastError;
      console.log(JSON.stringify({ level: "info", event: "imported", path: candidate.path, filename, hash }));
      return;
    }
    const details = [result.message, result.stderr, result.stdout].filter((value) => value.length > 0).join(" ").slice(0, 2000);
    state.lastError = details;
    deferred.delete(candidate.path);
    if (await androidReady()) {
      database.failure(hash, details, nextAttemptAt(attempt));
      console.error(JSON.stringify({ level: "error", event: "import_failed", path: candidate.path, hash, attempt, message: details }));
    } else {
      android.lost();
      deferred.add(candidate.path);
      database.defer(hash, details, Date.now() + retryDelay(attempt));
      console.error(JSON.stringify({ level: "error", event: "import_deferred", path: candidate.path, hash, message: details }));
    }
  }

  async function cycle(): Promise<void> {
    if (state.running) return;
    state.running = true;
    state.lastScanAt = new Date().toISOString();
    let ready: Promise<boolean> | undefined;
    const android = {
      ready: () => ready ??= androidReady(),
      lost: () => { ready = Promise.resolve(false); },
    };
    try {
      for (const candidate of inTurn(await scanner.scan())) {
        try {
          await processCandidate(candidate, android);
        } catch (error) {
          const message = errorMessage(error);
          state.lastError = message;
          console.error(JSON.stringify({ level: "error", event: "candidate_failed", path: candidate.path, message }));
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      state.lastError = message;
      console.error(JSON.stringify({ level: "error", event: "scan_failed", message }));
    } finally {
      state.running = false;
    }
  }

  return { cycle };
}
