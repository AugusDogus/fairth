import { afterEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Runs `reconcile` from a copied project with a container runtime that exits with the given status. */
async function reconcile(status: number): Promise<{ exitCode: number; stderr: string }> {
  const root = await mkdtemp(join(tmpdir(), "fairth-launcher-"));
  roots.push(root);
  await mkdir(join(root, "bin"));
  const launcher = join(root, "bin", "fairth-android");
  await copyFile(join(import.meta.dir, "fairth-android"), launcher);
  const child = Bun.spawn(["bash", launcher, "reconcile"], {
    env: { ...process.env, CONTAINER_RUNTIME: "stub_runtime", "BASH_FUNC_stub_runtime%%": `() { return ${status}; }` },
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return { exitCode, stderr };
}

describe("fairth-android reconcile", () => {
  test("explains how to recreate Android when provisioning asks for it", async () => {
    const result = await reconcile(75);
    expect(result.exitCode).toBe(75);
    expect(result.stderr).toContain("bin/fairth-android down");
    expect(result.stderr).toContain("bin/fairth-android up");
  });

  test("passes other provisioning results through", async () => {
    expect(await reconcile(0)).toEqual({ exitCode: 0, stderr: "" });
    expect(await reconcile(1)).toEqual({ exitCode: 1, stderr: "" });
  });
});
