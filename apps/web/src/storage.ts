import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import type { Config } from "./config";
import { parseSessionRequest, safeFilename, shortenFilename, type UploadMetadata, type UploadSession } from "./domain";

export type UploadStorage = ReturnType<typeof createUploadStorage>;

export class StorageError extends Error {
  constructor(readonly code: "not_found" | "conflict" | "invalid", message: string) {
    super(message);
  }
}

type CompletedUpload = Readonly<{ filename: string; sha256: string }>;

declare global {
  // Next can load this module once per bundle, so completions in progress are shared through the process.
  var fairthUploadCompletions: Map<string, Promise<CompletedUpload>> | undefined;
}
const completions = (globalThis.fairthUploadCompletions ??= new Map<string, Promise<CompletedUpload>>());

const dayMs = 24 * 60 * 60 * 1000;
const temporaryIdleMs = dayMs;
const sessionIdleMs = 30 * dayMs;
/** Leaves room within 255 bytes for the prefixes added here and by the worker's archive, plus the sidecar suffix. */
const maxStoredNameLength = 120;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code);
}

async function syncFile(path: string): Promise<void> {
  const file = await open(path, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Makes renames in a directory durable, where its filesystem supports that. */
async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } catch (error) {
    if (!hasCode(error, "EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS")) throw error;
  } finally {
    await directory.close();
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Writes a new file and hashes it in the same pass, failing as soon as it exceeds `maxBytes`. */
async function writeHashed(source: Readable, path: string, maxBytes: number): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(new StorageError("invalid", `The file is larger than the ${maxBytes}-byte limit.`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(source, measure, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  return { size, sha256: hash.digest("hex") };
}

async function* readInOrder(paths: readonly string[]): AsyncGenerator<Buffer> {
  for (const path of paths) yield* createReadStream(path);
}

async function readResult(directory: string): Promise<CompletedUpload | undefined> {
  let text: string;
  try {
    text = await readFile(join(directory, "result.json"), "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || !("filename" in value) || typeof value.filename !== "string" || !("sha256" in value) || typeof value.sha256 !== "string") {
    throw new Error(`The completed upload record in ${directory} is corrupt.`);
  }
  return { filename: value.filename, sha256: value.sha256 };
}

/** The latest modification time among the paths that exist. */
async function lastModified(paths: readonly string[]): Promise<number> {
  const times = await Promise.all(paths.map(async (path) => {
    try {
      return (await stat(path)).mtimeMs;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return 0;
      throw error;
    }
  }));
  return Math.max(...times);
}

function reportCleanupFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : "unknown error";
  console.error(JSON.stringify({ level: "error", event: "upload_cleanup_failed", message }));
}

async function removeIdleTemporaries(directory: string, pattern: RegExp, now: number): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !pattern.test(entry.name)) continue;
    const path = join(directory, entry.name);
    if (now - await lastModified([path]) > temporaryIdleMs) await rm(path, { force: true });
  }
}

async function readSession(path: string, maxBytes: number): Promise<UploadSession> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    throw new StorageError("not_found", "Upload session does not exist or is no longer resumable.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Companions start a new session only when this one is not found.
    throw new StorageError("not_found", "Upload session does not exist or is no longer resumable.");
  }
  if (typeof value !== "object" || value === null) {
    throw new StorageError("invalid", "Upload session metadata is corrupt. Remove the session and upload the file again.");
  }
  const record = Object.fromEntries(Object.entries(value));
  const parsed = parseSessionRequest(record, maxBytes);
  if (!parsed.ok || typeof record.id !== "string" || typeof record.createdAt !== "string") {
    throw new StorageError("invalid", "Upload session metadata is corrupt. Remove the session and upload the file again.");
  }
  return { ...parsed.value, id: record.id, createdAt: record.createdAt };
}

export function createUploadStorage(config: Config) {
  const sessionsRoot = join(config.incomingRoot, ".uploads");
  const readyRoot = join(config.incomingRoot, "ready");

  async function initialize(): Promise<void> {
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(readyRoot, { recursive: true }),
      mkdir(join(config.incomingRoot, "drop"), { recursive: true }),
      mkdir(join(config.incomingRoot, "archive"), { recursive: true }),
    ]);
    await removeAbandoned();
    setInterval(() => void removeAbandoned(), dayMs).unref();
  }

  /**
   * Removes sessions, including completed records, that have been idle for 30 days, and temporary files
   * untouched for a day. Judging by activity rather than age keeps slow uploads and transfers in progress.
   */
  async function removeAbandoned(now = Date.now()): Promise<void> {
    await removeIdleTemporaries(sessionsRoot, /\.(?:direct|stream)\.tmp$/, now).catch(reportCleanupFailure);
    const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch((error: unknown) => {
      reportCleanupFailure(error);
      return [];
    });
    for (const entry of entries) {
      const directory = join(sessionsRoot, entry.name);
      if (!entry.isDirectory() || !uuidPattern.test(entry.name) || completions.has(directory)) continue;
      await removeAbandonedFrom(directory, now).catch(reportCleanupFailure);
    }
  }

  async function removeAbandonedFrom(directory: string, now: number): Promise<void> {
    const chunks = join(directory, "chunks");
    // Storing a chunk updates the modification time of the chunks directory.
    const active = await lastModified([directory, chunks, join(directory, "session.json"), join(directory, "result.json")]);
    if (now - active > sessionIdleMs) {
      await rm(directory, { recursive: true, force: true });
      return;
    }
    await removeIdleTemporaries(directory, /\.tmp$/, now);
    if (await lastModified([chunks]) > 0) await removeIdleTemporaries(chunks, /\.tmp$/, now);
  }

  async function createSession(input: Omit<UploadSession, "id" | "createdAt">): Promise<UploadSession> {
    const session: UploadSession = { ...input, id: randomUUID(), createdAt: new Date().toISOString() };
    const directory = join(sessionsRoot, session.id);
    await mkdir(join(directory, "chunks"), { recursive: true });
    await writeJsonAtomic(join(directory, "session.json"), session);
    return session;
  }

  async function getSession(id: string): Promise<{ session: UploadSession; receivedChunks: number[] }> {
    const session = await readSession(join(sessionsRoot, id, "session.json"), config.maxUploadBytes);
    const chunkCount = Math.ceil(session.size / config.chunkBytes);
    const indexes = Array.from({ length: chunkCount }, (_, index) => index);
    const checks = indexes.map(async (index) => {
      try {
        const info = await stat(join(sessionsRoot, id, "chunks", String(index)));
        const expected = Math.min(config.chunkBytes, session.size - index * config.chunkBytes);
        return info.isFile() && info.size === expected ? index : undefined;
      } catch {
        return undefined;
      }
    });
    const receivedChunks = (await Promise.all(checks)).filter((index): index is number => index !== undefined);
    // A completed upload no longer has its chunks. Reporting them all sends clients straight to completion.
    if (receivedChunks.length < chunkCount && await readResult(join(sessionsRoot, id)) !== undefined) return { session, receivedChunks: indexes };
    return { session, receivedChunks };
  }

  async function putChunk(id: string, index: number, body: Readable, contentLength: number): Promise<void> {
    const session = await readSession(join(sessionsRoot, id, "session.json"), config.maxUploadBytes);
    if (await readResult(join(sessionsRoot, id)) !== undefined) throw new StorageError("conflict", "This upload is already complete.");
    const chunkCount = Math.ceil(session.size / config.chunkBytes);
    if (!Number.isSafeInteger(index) || index < 0 || index >= chunkCount) {
      throw new StorageError("invalid", `Chunk index must be between 0 and ${chunkCount - 1}.`);
    }
    const expected = Math.min(config.chunkBytes, session.size - index * config.chunkBytes);
    if (contentLength !== expected) {
      throw new StorageError("invalid", `Chunk ${index} must contain ${expected} bytes; received ${contentLength}.`);
    }
    const destination = join(sessionsRoot, id, "chunks", String(index));
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await pipeline(body, createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      const actual = (await stat(temporary)).size;
      if (actual !== expected) {
        throw new StorageError("invalid", `Chunk ${index} ended after ${actual} bytes; expected ${expected}.`);
      }
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async function publish(source: string, filename: string, metadata: UploadMetadata, sha256: string, expectedHash?: string): Promise<CompletedUpload> {
    if (expectedHash !== undefined && sha256 !== expectedHash) {
      throw new StorageError("invalid", `Completed upload SHA-256 mismatch. Expected ${expectedHash}; received ${sha256}.`);
    }
    const storedFilename = `${Date.now()}-${randomUUID()}-${shortenFilename(safeFilename(filename), maxStoredNameLength)}`;
    const mediaPath = join(readyRoot, storedFilename);
    const sidecarPath = `${mediaPath}.upload.json`;
    await syncFile(source);
    // The worker ignores a sidecar without media, but imports media without a sidecar as a manual drop.
    await writeJsonAtomic(sidecarPath, { originalFilename: filename, sha256, metadata, uploadedAt: new Date().toISOString() });
    try {
      await rename(source, mediaPath);
    } catch (error) {
      await rm(sidecarPath, { force: true }).catch(() => undefined);
      throw error;
    }
    await syncDirectory(readyRoot);
    return { filename: storedFilename, sha256 };
  }

  async function assembleSession(id: string): Promise<CompletedUpload> {
    const directory = join(sessionsRoot, id);
    const { session, receivedChunks } = await getSession(id);
    const completed = await readResult(directory);
    if (completed !== undefined) return completed;
    const count = Math.ceil(session.size / config.chunkBytes);
    if (receivedChunks.length !== count) throw new StorageError("conflict", `Upload is incomplete. Received ${receivedChunks.length} of ${count} chunks.`);
    const assembled = join(directory, `${randomUUID()}.assembled.tmp`);
    try {
      const chunks = receivedChunks.map((index) => join(directory, "chunks", String(index)));
      const { size, sha256 } = await writeHashed(Readable.from(readInOrder(chunks)), assembled, session.size);
      if (size !== session.size) throw new StorageError("conflict", `Upload assembled to ${size} bytes; expected ${session.size}. Retry the request.`);
      const result = await publish(assembled, session.filename, session.metadata, sha256, session.sha256);
      await writeJsonAtomic(join(directory, "result.json"), result);
      await syncDirectory(directory);
      // The upload is already published, so leftover chunks only wait for removeAbandoned.
      await rm(join(directory, "chunks"), { recursive: true, force: true }).catch(() => undefined);
      return result;
    } finally {
      await rm(assembled, { force: true }).catch(() => undefined);
    }
  }

  /** Publishes a session once: a concurrent call joins the completion in progress, and a later one gets its result. */
  function completeSession(id: string): Promise<CompletedUpload> {
    const directory = join(sessionsRoot, id);
    const current = completions.get(directory);
    if (current !== undefined) return current;
    const completion = assembleSession(id).finally(() => completions.delete(directory));
    completions.set(directory, completion);
    return completion;
  }

  async function acceptDirect(filename: string, metadata: UploadMetadata, body: Readable, contentLength: number): Promise<CompletedUpload> {
    if (contentLength <= 0 || contentLength > config.maxUploadBytes) throw new StorageError("invalid", `Content-Length must be between 1 and ${config.maxUploadBytes}.`);
    const temporary = join(sessionsRoot, `${randomUUID()}.direct.tmp`);
    await mkdir(dirname(temporary), { recursive: true });
    try {
      const { size, sha256 } = await writeHashed(body, temporary, contentLength);
      if (size !== contentLength) {
        throw new StorageError("invalid", `Upload ended after ${size} bytes; Content-Length declared ${contentLength}.`);
      }
      return await publish(temporary, filename, metadata, sha256);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /**
   * Accepts a body of unknown length, such as a file an MCP client points Fairth at, stopping as soon
   * as it passes the upload limit. With `exactBytes` or `expectedSha256`, the file is published only if
   * it has exactly that size or digest, so a truncated transfer is never queued.
   */
  async function acceptStream(
    filename: string,
    metadata: UploadMetadata,
    body: Readable,
    options: Readonly<{ exactBytes?: number; expectedSha256?: string }> = {},
  ): Promise<{ filename: string; sha256: string; size: number }> {
    const maxBytes = Math.min(options.exactBytes ?? config.maxUploadBytes, config.maxUploadBytes);
    const temporary = join(sessionsRoot, `${randomUUID()}.stream.tmp`);
    await mkdir(dirname(temporary), { recursive: true });
    try {
      const { size, sha256 } = await writeHashed(body, temporary, maxBytes);
      if (size === 0) throw new StorageError("invalid", "The file is empty.");
      if (options.exactBytes !== undefined && size !== options.exactBytes) {
        throw new StorageError("invalid", `The upload ended after ${size} bytes; ${options.exactBytes} were expected. Nothing was queued.`);
      }
      return { ...(await publish(temporary, filename, metadata, sha256, options.expectedSha256?.toLowerCase())), size };
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  return { initialize, removeAbandoned, createSession, getSession, putChunk, completeSession, acceptDirect, acceptStream };
}
