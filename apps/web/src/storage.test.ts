import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createUploadStorage } from "./storage";

const day = 24 * 60 * 60 * 1000;

async function withStorage(run: (root: string, storage: ReturnType<typeof createUploadStorage>) => Promise<void>, maxUploadBytes = 100): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "fairth-upload-"));
  try {
    const storage = createUploadStorage({
      host: "127.0.0.1", port: 1, incomingRoot: root, authDataRoot: root, publicBaseUrl: "http://127.0.0.1:3000",
      androidWorkerUrl: "http://127.0.0.1:3001", androidViewerUrl: "http://127.0.0.1:6080/vnc.html",
      maxUploadBytes, chunkBytes: 4, mcpResource: undefined,
    });
    await storage.initialize();
    await run(root, storage);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function receivedSession(storage: ReturnType<typeof createUploadStorage>, filename = "hello.jpg"): Promise<string> {
  const session = await storage.createSession({ filename, size: 5, metadata: {} });
  await storage.putChunk(session.id, 0, Readable.from("hell"), 4);
  await storage.putChunk(session.id, 1, Readable.from("o"), 1);
  return session.id;
}

async function age(path: string, days: number): Promise<void> {
  const time = new Date(Date.now() - days * day);
  await utimes(path, time, time);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

describe("upload storage", () => {
  test("resumes chunks and atomically publishes their assembled content", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-upload-"));
    try {
      const storage = createUploadStorage({
        host: "127.0.0.1", port: 1, incomingRoot: root, authDataRoot: root, publicBaseUrl: "http://127.0.0.1:3000",
        androidWorkerUrl: "http://127.0.0.1:3001", androidViewerUrl: "http://127.0.0.1:6080/vnc.html",
        maxUploadBytes: 100, chunkBytes: 4, mcpResource: undefined,
      });
      await storage.initialize();
      const session = await storage.createSession({ filename: "hello world.jpg", size: 11, metadata: {} });
      await storage.putChunk(session.id, 0, Readable.from("hell"), 4);
      await storage.putChunk(session.id, 1, Readable.from("o wo"), 4);
      expect((await storage.getSession(session.id)).receivedChunks).toEqual([0, 1]);
      await storage.putChunk(session.id, 2, Readable.from("rld"), 3);
      const completed = await storage.completeSession(session.id);
      expect(completed.sha256).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
      expect(await readFile(join(root, "ready", completed.filename), "utf8")).toBe("hello world");
      expect((await readdir(join(root, "ready"))).sort()).toEqual([completed.filename, `${completed.filename}.upload.json`].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("publishes once when completion is repeated or concurrent", async () => {
    await withStorage(async (root, storage) => {
      const id = await receivedSession(storage);
      const [first, second] = await Promise.all([storage.completeSession(id), storage.completeSession(id)]);
      expect(second).toEqual(first);
      expect(await storage.completeSession(id)).toEqual(first);
      expect((await storage.getSession(id)).receivedChunks).toEqual([0, 1]);
      await expect(storage.putChunk(id, 0, Readable.from("hell"), 4)).rejects.toMatchObject({ code: "conflict" });
      expect(await readdir(join(root, "ready"))).toHaveLength(2);
      expect((await readdir(join(root, ".uploads", id))).sort()).toEqual(["result.json", "session.json"]);
    });
  });

  test("completes a session whose previous completion was interrupted", async () => {
    await withStorage(async (root, storage) => {
      const id = await receivedSession(storage);
      await writeFile(join(root, ".uploads", id, "complete.lock"), "");
      expect((await storage.completeSession(id)).filename).toEndWith("-hello.jpg");
    });
  });

  test("can complete after an incomplete attempt", async () => {
    await withStorage(async (_root, storage) => {
      const session = await storage.createSession({ filename: "a.jpg", size: 2, metadata: {} });
      await expect(storage.completeSession(session.id)).rejects.toMatchObject({ code: "conflict" });
      await storage.putChunk(session.id, 0, Readable.from("ok"), 2);
      expect((await storage.completeSession(session.id)).filename).toEndWith("-a.jpg");
    });
  });

  test("reports unknown sessions as not found, but not unreadable ones", async () => {
    await withStorage(async (root, storage) => {
      await expect(storage.completeSession("dead-beef")).rejects.toMatchObject({ code: "not_found" });
      await expect(storage.putChunk("dead-beef", 0, Readable.from("a"), 1)).rejects.toMatchObject({ code: "not_found" });
      await mkdir(join(root, ".uploads", "abc", "session.json"), { recursive: true });
      await expect(storage.getSession("abc")).rejects.toMatchObject({ code: "EISDIR" });
    });
  });

  test("assembles many chunks in order without leaking stream listeners", async () => {
    const warnings: string[] = [];
    const listener = (warning: Error) => warnings.push(warning.name);
    process.on("warning", listener);
    try {
      await withStorage(async (root, storage) => {
        const body = Array.from({ length: 40 }, (_, index) => String(index).padStart(4, "0"));
        const session = await storage.createSession({ filename: "long.mp4", size: 160, metadata: {} });
        for (const [index, chunk] of body.entries()) await storage.putChunk(session.id, index, Readable.from(chunk), 4);
        const completed = await storage.completeSession(session.id);
        expect(await readFile(join(root, "ready", completed.filename), "utf8")).toBe(body.join(""));
        expect(completed.sha256).toBe(new Bun.CryptoHasher("sha256").update(body.join("")).digest("hex"));
      }, 1000);
      await Bun.sleep(0);
      expect(warnings).toEqual([]);
    } finally {
      process.off("warning", listener);
    }
  });

  test("publishes nothing when the digest does not match", async () => {
    await withStorage(async (root, storage) => {
      const session = await storage.createSession({ filename: "a.jpg", size: 2, sha256: "0".repeat(64), metadata: {} });
      await storage.putChunk(session.id, 0, Readable.from("ok"), 2);
      await expect(storage.completeSession(session.id)).rejects.toMatchObject({ code: "invalid" });
      await expect(storage.acceptStream("a.jpg", {}, Readable.from("ok"), { expectedSha256: "0".repeat(64) })).rejects.toMatchObject({ code: "invalid" });
      expect(await readdir(join(root, "ready"))).toEqual([]);
      expect(await readdir(join(root, ".uploads"))).toEqual([session.id]);
      expect((await storage.getSession(session.id)).receivedChunks).toEqual([0]);
    });
  });

  test("rejects a direct upload whose length differs from Content-Length", async () => {
    await withStorage(async (root, storage) => {
      await expect(storage.acceptDirect("a.jpg", {}, Readable.from("hello"), 6)).rejects.toMatchObject({ code: "invalid" });
      await expect(storage.acceptDirect("a.jpg", {}, Readable.from("hello"), 4)).rejects.toMatchObject({ code: "invalid" });
      expect(await readdir(join(root, "ready"))).toEqual([]);
      expect(await readdir(join(root, ".uploads"))).toEqual([]);
    });
  });

  test("publishes long names with their extension, sidecar, and room for the archive prefix", async () => {
    await withStorage(async (root, storage) => {
      const filename = `${"a".repeat(251)}.jpg`;
      const completed = await storage.completeSession(await receivedSession(storage, filename));
      expect(completed.filename).toEndWith("a.jpg");
      expect(`${Date.now()}-${crypto.randomUUID()}-${completed.filename}.upload.json`.length).toBeLessThanOrEqual(255);
      expect((await readdir(join(root, "ready"))).sort()).toEqual([completed.filename, `${completed.filename}.upload.json`].sort());
    });
  });

  test("keeps the chunks and leaves nothing behind when publishing fails", async () => {
    await withStorage(async (root, storage) => {
      const id = await receivedSession(storage);
      await chmod(join(root, "ready"), 0o500);
      // Root ignores directory permissions, so remove the directory instead.
      if (process.getuid?.() === 0) await rm(join(root, "ready"), { recursive: true });
      await expect(storage.completeSession(id)).rejects.toThrow();
      expect((await storage.getSession(id)).receivedChunks).toEqual([0, 1]);
      await mkdir(join(root, "ready"), { recursive: true });
      await chmod(join(root, "ready"), 0o700);
      await storage.completeSession(id);
      expect(await readdir(join(root, "ready"))).toHaveLength(2);
    });
  });

  test("removes only sessions and temporary files that have long been idle", async () => {
    await withStorage(async (root, storage) => {
      const uploads = join(root, ".uploads");
      const idle = await receivedSession(storage);
      const active = await receivedSession(storage);
      const finished = await receivedSession(storage);
      await storage.completeSession(finished);
      for (const id of [idle, active]) await age(join(uploads, id, "chunks"), 31);
      for (const id of [idle, active, finished]) {
        await age(join(uploads, id, "session.json"), 31);
        await age(join(uploads, id), 31);
      }
      await storage.putChunk(active, 1, Readable.from("o"), 1);
      const stale = [join(uploads, "a.direct.tmp"), join(uploads, "b.stream.tmp"), join(uploads, active, "c.assembled.tmp"), join(uploads, active, "chunks", "0.d.tmp")];
      for (const path of stale) {
        await writeFile(path, "x");
        await age(path, 2);
      }
      await writeFile(join(uploads, "live.stream.tmp"), "x");
      await mkdir(join(uploads, "unrelated"));
      await age(join(uploads, "unrelated"), 90);

      await storage.removeAbandoned();

      expect((await readdir(uploads)).sort()).toEqual([active, finished, "live.stream.tmp", "unrelated"].sort());
      for (const path of stale) expect(await exists(path)).toBe(false);
      await age(join(uploads, finished, "result.json"), 31);
      await age(join(uploads, finished), 31);
      await storage.removeAbandoned();
      expect(await exists(join(uploads, finished))).toBe(false);
      expect((await storage.completeSession(active)).filename).toEndWith("-hello.jpg");
    });
  });
});
