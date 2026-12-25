import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { createStableScanner, sha256 } from "./scanner.js";

describe("stable scanner", () => {
  test("returns supported media only after the stabilization window", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-scanner-"));
    try {
      await mkdir(join(root, "drop"));
      await mkdir(join(root, "ready"));
      await writeFile(join(root, "drop", "photo.jpg"), "media");
      await writeFile(join(root, "drop", "note.txt"), "ignore");
      const scanner = createStableScanner({
        adbEndpoint: "127.0.0.1:5555", androidMediaDirectory: "/sdcard/DCIM/Camera",
        googlePhotosPackage: "photos", healthPort: 1, dataDirectory: root,
        incomingRoot: root, pollIntervalMs: 1, provisioningStateDirectory: join(root, "provisioning"), stableForMs: 10, maxRetries: 1,
      });
      expect(await scanner.scan(100)).toHaveLength(0);
      const candidates = await scanner.scan(111);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({ path: join(root, "drop", "photo.jpg"), size: 5 });
      expect(candidates[0]?.mtimeMs).toBeGreaterThan(0);
      expect(await sha256(join(root, "drop", "photo.jpg"))).toBe("721c9525ade2ea8903d343ef25cf68b9bf4ab0aad56bb7b01fbe48d09bc7fcf4");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("hashes a waiting file once until it changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-scanner-"));
    try {
      await mkdir(join(root, "drop"));
      const path = join(root, "drop", "photo.jpg");
      await writeFile(path, "media");
      let hashes = 0;
      const scanner = createStableScanner({ ...loadConfig(), incomingRoot: root, stableForMs: 10 }, async (file) => {
        hashes += 1;
        if (hashes === 1) throw new Error("read failed");
        return sha256(file);
      });
      const digestAt = async (now: number) => {
        const [candidate] = await scanner.scan(now);
        return candidate === undefined ? undefined : scanner.digest(candidate);
      };

      expect(await digestAt(100)).toBeUndefined();
      await expect(digestAt(120)).rejects.toThrow("read failed");
      const first = await digestAt(140);
      expect(first).toBe(await sha256(path));
      expect(await digestAt(160)).toBe(first);
      expect(hashes).toBe(2);

      await writeFile(path, "changed media");
      expect(await digestAt(180)).toBeUndefined();
      expect(await digestAt(200)).toBe(await sha256(path));
      expect(hashes).toBe(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not reuse a digest for a file replaced after the scan", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-scanner-"));
    try {
      await mkdir(join(root, "drop"));
      const path = join(root, "drop", "photo.jpg");
      await writeFile(path, "media");
      const scanner = createStableScanner({ ...loadConfig(), incomingRoot: root, stableForMs: 10 });
      await scanner.scan(100);
      const [candidate] = await scanner.scan(120);
      if (candidate === undefined) throw new Error("Expected a stable candidate");
      expect(await scanner.digest(candidate)).toBe(await sha256(path));

      await writeFile(path, "replacement media");
      expect(await scanner.digest(candidate)).toBeUndefined();
      expect(await scanner.scan(140)).toEqual([]);
      const [replacement] = await scanner.scan(160);
      if (replacement === undefined) throw new Error("Expected the replacement to become stable");
      expect(await scanner.digest(replacement)).toBe(await sha256(path));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("discards a digest when the file is replaced while it is hashed", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-scanner-"));
    try {
      await mkdir(join(root, "drop"));
      const path = join(root, "drop", "photo.jpg");
      await writeFile(path, "media");
      const scanner = createStableScanner({ ...loadConfig(), incomingRoot: root, stableForMs: 10 }, async (file) => {
        const value = await sha256(file);
        await writeFile(file, "replacement media");
        return value;
      });
      await scanner.scan(100);
      const [candidate] = await scanner.scan(120);
      if (candidate === undefined) throw new Error("Expected a stable candidate");
      expect(await scanner.digest(candidate)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)("skips a path it cannot inspect", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-scanner-"));
    const locked = join(root, "drop", "a-locked");
    try {
      await mkdir(locked, { recursive: true });
      await writeFile(join(locked, "a.jpg"), "a");
      await writeFile(join(root, "drop", "b.jpg"), "b");
      await chmod(locked, 0o444);
      const scanner = createStableScanner({ ...loadConfig(), incomingRoot: root, stableForMs: 10 });
      await scanner.scan(100);
      expect((await scanner.scan(120)).map((candidate) => candidate.path)).toEqual([join(root, "drop", "b.jpg")]);
    } finally {
      await chmod(locked, 0o755);
      await rm(root, { recursive: true, force: true });
    }
  });
});
