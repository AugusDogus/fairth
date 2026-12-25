import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdb } from "./adb.js";
import { loadConfig } from "./config.js";
import { createAndroidController } from "./controller.js";
import { createImportDatabase } from "./database.js";
import { createHealthServer } from "./health.js";

test("the unauthenticated worker API listens only on loopback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fairth-health-"));
  const database = createImportDatabase(directory);
  const adb = createAdb(loadConfig());
  const server = createHealthServer(0, adb, database, { running: false }, createAndroidController(adb, database));
  try {
    if (!server.listening) await once(server, "listening");
    expect(server.address()).toMatchObject({ address: "127.0.0.1" });
  } finally {
    server.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
