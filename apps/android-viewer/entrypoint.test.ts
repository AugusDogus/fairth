import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("starts the display after an unclean stop left an X lock and socket behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "fairth-viewer-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const log = join(root, "events");
  const lock = join(root, ".X0-lock");
  const socket = join(root, ".X11-unix", "X0");
  await mkdir(join(root, ".X11-unix"));
  await writeFile(log, "");
  await writeFile(lock, "         1\n");
  const stale = Bun.listen({ unix: socket, socket: { data() {} } });
  cleanups.push(async () => stale.stop(true));

  // Shell functions stand in for the viewer's programs. Xvfb refuses a display whose lock names a live process.
  const stubs = `
Xvfb() {
  if test -e '${lock}'; then echo refused >>'${log}'; exit 1; fi
  echo started >>'${log}'
  exec '${process.execPath}' -e 'Bun.listen({ unix: "${socket}", socket: { data() {} } })'
}
openbox() { echo openbox >>'${log}'; }
adb() { echo "adb $*" >>'${log}'; }
x11vnc() { :; }
websockify() { :; }
scrcpy() { :; }
`;

  // Keep the script off the host's /tmp, and its container-wide kill away from host processes.
  const source = await readFile(join(import.meta.dir, "entrypoint.sh"), "utf8");
  expect(source).toContain("kill -TERM -1");
  const script = join(root, "entrypoint.sh");
  await writeFile(script, stubs + source.replaceAll("/tmp/", `${root}/`).replaceAll("kill -TERM -1", "kill -TERM 0"));

  const child = Bun.spawn(["sh", script], {
    detached: true,
    env: { ...process.env, ADB_ENDPOINT: "android:5555" },
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.push(async () => {
    process.kill(-child.pid, "SIGKILL");
    await child.exited;
  });

  const deadline = Date.now() + 4000;
  let events = "";
  while (Date.now() < deadline && !(events.includes("adb connect") && events.includes("openbox") && /started|refused/.test(events))) {
    await Bun.sleep(20);
    events = await readFile(log, "utf8");
  }
  expect(events).toContain("started\n");
  expect(events).not.toContain("refused");
  expect(events).toContain("openbox\n");
  expect(events).toContain("adb connect android:5555\n");
});
