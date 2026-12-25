import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Config } from "./config.js";
import { errorCode } from "./manifest.js";

export type Candidate = Readonly<{ path: string; size: number; mtimeMs: number }>;
type Observation = Readonly<{ size: number; mtimeMs: number; stableSince: number; sha256?: string }>;

const MEDIA_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".dng",
  ".mp4", ".mov", ".m4v", ".3gp", ".mkv", ".webm",
]);

async function walk(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...await walk(path));
    else if (entry.isFile() && MEDIA_EXTENSIONS.has(extname(entry.name).toLowerCase())) paths.push(path);
  }
  return paths;
}

export function createStableScanner(config: Config, hashFile = sha256) {
  const observations = new Map<string, Observation>();

  async function scan(now = Date.now()): Promise<Candidate[]> {
    const paths = [...await walk(join(config.incomingRoot, "ready")), ...await walk(join(config.incomingRoot, "drop"))];
    const present = new Set(paths);
    const candidates: Candidate[] = [];
    for (const path of paths) {
      let info;
      try {
        info = await stat(path);
      } catch (error) {
        observations.delete(path);
        if (errorCode(error) !== "ENOENT") {
          console.error(JSON.stringify({ level: "error", event: "stat_failed", path, message: error instanceof Error ? error.message : "Unknown error" }));
        }
        continue;
      }
      const previous = observations.get(path);
      if (previous === undefined || previous.size !== info.size || previous.mtimeMs !== info.mtimeMs) {
        observations.set(path, { size: info.size, mtimeMs: info.mtimeMs, stableSince: now });
      } else if (now - previous.stableSince >= config.stableForMs) {
        candidates.push({ path, size: info.size, mtimeMs: info.mtimeMs });
      }
    }
    for (const path of observations.keys()) if (!present.has(path)) observations.delete(path);
    return candidates;
  }

  /** Hashes a candidate once, then reuses the digest. Returns undefined when the file changed since it was scanned. */
  async function digest(candidate: Candidate): Promise<string | undefined> {
    const observation = observations.get(candidate.path);
    const current = observation?.size === candidate.size && observation.mtimeMs === candidate.mtimeMs ? observation : undefined;
    const value = current?.sha256 ?? await hashFile(candidate.path);
    // Checked after hashing, which can itself take long enough for the file to be replaced.
    if (!await isUnchanged(candidate)) return undefined;
    if (current !== undefined) observations.set(candidate.path, { ...current, sha256: value });
    return value;
  }

  function forget(path: string): void { observations.delete(path); }
  return { scan, digest, forget };
}

/** A cycle can outlast many imports, so a file may be replaced between its scan and its turn. */
export async function isUnchanged(candidate: Candidate): Promise<boolean> {
  const info = await stat(candidate.path);
  return info.size === candidate.size && info.mtimeMs === candidate.mtimeMs;
}

export async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
