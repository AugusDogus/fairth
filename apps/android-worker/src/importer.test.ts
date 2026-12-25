import { describe, expect, setSystemTime, test } from "bun:test";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "./config.js";
import { createImportDatabase } from "./database.js";
import { createImporter, type ImporterState } from "./importer.js";

type Harness = Readonly<{
  drop: string;
  database: ReturnType<typeof createImportDatabase>;
  state: ImporterState;
  /** Paths handed to Android, in order. */
  attempts: string[];
  device: { online: boolean; accepts: boolean; onImport: (path: string) => void | Promise<void> };
  /** Runs one cycle two hours after the previous one, so every backoff has passed. */
  cycle: () => Promise<void>;
}>;

async function withImporter(run: (harness: Harness) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "fairth-importer-"));
  const drop = join(root, "incoming", "drop");
  await mkdir(drop, { recursive: true });
  const database = createImportDatabase(root);
  const state: ImporterState = { running: false };
  const attempts: string[] = [];
  const device: Harness["device"] = { online: true, accepts: true, onImport: () => {} };
  const importer = createImporter({ ...loadConfig(), incomingRoot: join(root, "incoming"), stableForMs: 1, maxRetries: 2 }, database, {
    health: async () => ({ connected: device.online, booted: device.online, photosInstalled: false }),
    importMedia: async (path) => {
      attempts.push(path);
      await device.onImport(path);
      return device.accepts && device.online
        ? { ok: true, stdout: "", stderr: "" }
        : { ok: false, message: "adb failed", stdout: "", stderr: "" };
    },
  }, state);
  let now = Date.now();
  const cycle = async () => {
    now += 2 * 60 * 60_000;
    setSystemTime(new Date(now));
    await importer.cycle();
  };
  try {
    await run({ drop, database, state, attempts, device, cycle });
  } finally {
    setSystemTime();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}

const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

describe("media importer", () => {
  test("moves unchanged bytes into Android using the original name and capture time", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-importer-"));
    const incomingRoot = join(root, "incoming");
    const dataDirectory = join(root, "data");
    const ready = join(incomingRoot, "ready");
    await mkdir(ready, { recursive: true });
    await mkdir(dataDirectory, { recursive: true });
    const sourcePath = join(ready, "server-generated-name.jpg");
    const bytes = Buffer.from("unchanged camera bytes");
    await writeFile(sourcePath, bytes);
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    await writeFile(`${sourcePath}.upload.json`, JSON.stringify({
      originalFilename: "IMG_20200102_030405.jpg",
      sha256: digest,
      metadata: { capturedAt: "2020-01-02T03:04:05.678Z", deviceId: "pixel" },
    }));
    const config: Config = {
      adbEndpoint: "127.0.0.1:5555",
      androidMediaDirectory: "/storage/emulated/0/DCIM/Camera",
      googlePhotosPackage: "com.google.android.apps.photos",
      healthPort: 1,
      dataDirectory,
      incomingRoot,
      pollIntervalMs: 1,
      provisioningStateDirectory: join(root, "provisioning"),
      stableForMs: 1,
      maxRetries: 2,
    };
    const database = createImportDatabase(dataDirectory);
    const state: ImporterState = { running: false };
    const calls: Array<Readonly<{ filename: string; capturedAtMs: number; sha256: string; bytes: Buffer }>> = [];
    const importer = createImporter(config, database, {
      health: async () => ({ connected: true, booted: true, photosInstalled: true }),
      importMedia: async (path, filename, capturedAtMs, expectedSha256) => {
        calls.push({ filename, capturedAtMs, sha256: expectedSha256, bytes: await readFile(path) });
        return { ok: true, stdout: "indexed", stderr: "" };
      },
    }, state);

    try {
      await importer.cycle();
      await Bun.sleep(2);
      await importer.cycle();

      expect(calls).toEqual([{
        filename: "IMG_20200102_030405.jpg",
        capturedAtMs: 1_577_934_245_678,
        sha256: digest,
        bytes,
      }]);
      expect(database.counts()).toEqual({ pending: 0, imported: 1, failed: 0, duplicate: 0 });
      const archiveDates = await readdir(join(incomingRoot, "archive"));
      const archived = await readdir(join(incomingRoot, "archive", archiveDates[0] ?? "missing"));
      const archivedMedia = archived.find((name) => !name.endsWith(".upload.json"));
      expect(archivedMedia).toBeDefined();
      if (archivedMedia !== undefined) {
        expect(await readFile(join(incomingRoot, "archive", archiveDates[0] ?? "missing", archivedMedia))).toEqual(bytes);
      }
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("waits out an Android outage without using up attempts", () => withImporter(async ({ drop, database, state, attempts, device, cycle }) => {
    await writeFile(join(drop, "a.jpg"), "a");
    device.online = false;
    for (let index = 0; index < 5; index += 1) await cycle();
    expect(attempts).toEqual([]);
    expect(database.find(digest("a"))).toBeUndefined();
    expect(state.lastError).toContain("Android");

    device.online = true;
    await cycle();
    expect(database.find(digest("a"))).toMatchObject({ status: "imported", attempts: 1 });
    expect(state.lastError).toBeUndefined();
  }));

  test("does not count an attempt that Android dropped out of", () => withImporter(async ({ drop, database, attempts, device, cycle }) => {
    await writeFile(join(drop, "a.jpg"), "a");
    await writeFile(join(drop, "b.jpg"), "b");
    device.onImport = () => { device.online = false; };
    await cycle();
    for (let index = 0; index < 6; index += 1) {
      device.online = true;
      await cycle();
    }
    // Three attempts each, past the limit of two, taken in turns.
    for (const name of ["a.jpg", "b.jpg"]) expect(attempts.filter((path) => path === join(drop, name))).toHaveLength(3);
    expect(database.counts()).toMatchObject({ imported: 0, failed: 2 });

    device.online = true;
    device.onImport = () => {};
    await cycle();
    expect(database.counts()).toMatchObject({ imported: 2, failed: 0 });
  }));

  test("imports other files when some always take Android offline", () => withImporter(async ({ drop, database, device, cycle }) => {
    const names = ["a.jpg", "b.jpg", "c.jpg", "d.jpg"];
    for (const name of names) await writeFile(join(drop, name), name);
    // Whichever two files go first are the bad ones, so the result does not depend on directory order.
    const bad = new Set<string>();
    device.onImport = (path) => {
      if (bad.size < 2) bad.add(path);
      if (bad.has(path)) device.online = false;
    };
    for (let index = 0; index < 6; index += 1) {
      device.online = true;
      await cycle();
    }
    expect(database.counts()).toMatchObject({ imported: 2, failed: 2 });
    expect((await readdir(drop)).map((name) => join(drop, name)).sort()).toEqual([...bad].sort());
  }));

  test("never archives media that replaced a file during the cycle", () => withImporter(async ({ drop, database, attempts, device, cycle }) => {
    const paths = [join(drop, "a.jpg"), join(drop, "b.jpg")];
    for (const path of paths) await writeFile(path, `old ${path}`);
    // The first import replaces both the file being imported and the one still waiting.
    device.onImport = async () => {
      device.onImport = () => {};
      for (const path of paths) await writeFile(path, `replacement ${path}`);
    };
    await cycle();
    await cycle();
    expect(attempts).toHaveLength(1);
    expect((await readdir(drop)).sort()).toEqual(["a.jpg", "b.jpg"]);
    for (const path of paths) expect(database.find(digest(`replacement ${path}`))).toBeUndefined();

    await cycle();
    await cycle();
    expect(await readdir(drop)).toEqual([]);
    for (const path of paths) expect(database.find(digest(`replacement ${path}`))?.status).toBe("imported");
  }));

  test("still archives duplicates during an outage", () => withImporter(async ({ drop, database, device, cycle }) => {
    await writeFile(join(drop, "a.jpg"), "a");
    await cycle();
    await cycle();
    await writeFile(join(drop, "copy.jpg"), "a");
    device.online = false;
    await cycle();
    await cycle();
    expect(await readdir(drop)).toEqual([]);
    expect(database.counts()).toEqual({ pending: 0, imported: 1, failed: 0, duplicate: 1 });
  }));

  test("stops at the retry limit when a reachable Android rejects a file", () => withImporter(async ({ drop, database, attempts, device, cycle }) => {
    await writeFile(join(drop, "a.jpg"), "a");
    device.accepts = false;
    await cycle();
    await cycle();
    expect(database.list({ limit: 1 }).imports[0]?.nextAttemptAt).toBeDefined();
    for (let index = 0; index < 4; index += 1) await cycle();
    expect(attempts).toHaveLength(2);
    expect(database.list({ limit: 1 }).imports[0]).toMatchObject({ status: "failed", attempts: 2 });
    expect(database.list({ limit: 1 }).imports[0]?.nextAttemptAt).toBeUndefined();
    expect(await readdir(drop)).toEqual(["a.jpg"]);
  }));

  test("resumes an import interrupted during its last attempt", () => withImporter(async ({ drop, database, cycle }) => {
    const path = join(drop, "a.jpg");
    await writeFile(path, "a");
    database.begin(digest("a"), path, "a.jpg");
    database.begin(digest("a"), path, "a.jpg");
    await cycle();
    await cycle();
    expect(database.find(digest("a"))?.status).toBe("imported");
  }));

  test.skipIf(process.getuid?.() === 0)("imports the files after one it cannot read or archive", () => withImporter(async ({ drop, database, state, attempts, cycle }) => {
    const locked = join(drop, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "unmovable.jpg"), "unmovable");
    await writeFile(join(drop, "unreadable.jpg"), "unreadable");
    await writeFile(join(drop, "z.jpg"), "z");
    await chmod(join(drop, "unreadable.jpg"), 0o000);
    await chmod(locked, 0o555);
    try {
      for (let index = 0; index < 4; index += 1) await cycle();
      expect(attempts.sort()).toEqual([join(locked, "unmovable.jpg"), join(drop, "z.jpg")]);
      expect(database.counts()).toEqual({ pending: 0, imported: 2, failed: 0, duplicate: 0 });
      expect((await readdir(drop)).sort()).toEqual(["locked", "unreadable.jpg"]);
      expect(await readdir(locked)).toEqual(["unmovable.jpg"]);
      expect(state.lastError).toContain("EACCES");
    } finally {
      await chmod(locked, 0o755);
    }
  }));
});
