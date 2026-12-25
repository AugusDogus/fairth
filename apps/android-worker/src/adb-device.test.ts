import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdb } from "./adb.js";
import { loadConfig } from "./config.js";

async function withDevice(run: (device: Readonly<{ root: string; camera: string; adb: ReturnType<typeof createAdb> }>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "fairth-adb-"));
  const camera = join(root, "camera");
  for (const directory of [camera, join(root, "sdcard")]) await mkdir(directory);
  const path = process.env.PATH;
  process.env.PATH = `${join(import.meta.dir, "fake-android")}:${path ?? ""}`;
  process.env.FAKE_ANDROID_ROOT = root;
  try {
    await run({ root, camera, adb: createAdb({ ...loadConfig(), androidMediaDirectory: camera, dataDirectory: root }) });
  } finally {
    process.env.PATH = path;
    delete process.env.FAKE_ANDROID_ROOT;
    await rm(root, { recursive: true, force: true });
  }
}

const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

describe("importing into the Android camera roll", () => {
  test("keeps both files when different media share a filename", () => withDevice(async ({ root, camera, adb }) => {
    const importBytes = async (bytes: string) => {
      const source = join(root, "source.jpg");
      await writeFile(source, bytes);
      return adb.importMedia(source, "IMG_1.jpg", 1_577_934_245_678, digest(bytes));
    };
    const alternative = `IMG_1-${digest("second").slice(0, 8)}.jpg`;

    expect((await importBytes("first")).ok).toBe(true);
    expect(await readdir(camera)).toEqual(["IMG_1.jpg"]);
    expect((await importBytes("second")).ok).toBe(true);
    expect((await importBytes("second")).ok).toBe(true);

    expect((await readdir(camera)).sort()).toEqual([alternative, "IMG_1.jpg"].sort());
    expect(await readFile(join(camera, "IMG_1.jpg"), "utf8")).toBe("first");
    expect(await readFile(join(camera, alternative), "utf8")).toBe("second");
    expect((await readFile(join(root, "pushes"), "utf8")).trim().split("\n")).toHaveLength(2);

    await writeFile(join(camera, alternative), "someone else's file");
    expect((await importBytes("second")).ok).toBe(false);
    expect(await readFile(join(camera, alternative), "utf8")).toBe("someone else's file");
  }));
});

describe("Google Photos status", () => {
  test("ignores an earlier screen when the current one cannot be read", () => withDevice(async ({ root, adb }) => {
    const marker = join(root, "photos-backup-ready");
    await writeFile(marker, "ready");
    await writeFile(
      join(root, "sdcard", "fairth-status-window.xml"),
      '<node text="" resource-id="com.google.android.apps.photos:id/switchWidget" package="com.google.android.apps.photos" content-desc="" clickable="true" checked="false" enabled="true" bounds="[0,0][1,1]"/>',
    );

    expect((await adb.googlePhotosProgress()).state).toBe("idle");
    await access(marker);
  }));
});
