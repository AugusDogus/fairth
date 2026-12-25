import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthService } from "@/auth";
import { createCompanionPresence } from "@/presence";
import { pairingStatus } from "./paired-phones";

const base = "http://127.0.0.1:3000";

test("reports a phone as paired from its first check-in until it is revoked, however long it stays quiet", async () => {
  const root = await mkdtemp(join(tmpdir(), "fairth-pairing-"));
  const authService = await createAuthService({
    host: "127.0.0.1",
    port: 1,
    incomingRoot: root,
    authDataRoot: root,
    androidWorkerUrl: "http://127.0.0.1:3001",
    androidViewerUrl: "http://localhost:6080/",
    publicBaseUrl: base,
    maxUploadBytes: 100,
    chunkBytes: 4,
    mcpResource: undefined,
  });
  try {
    const presence = createCompanionPresence(root);
    const token = new URL(authService.ownerSetupUrl() ?? "").searchParams.get("token") ?? "";
    const owner = await authService.createOwner({ token, name: "Owner", email: "owner@example.com", password: "correct horse battery staple" });
    if (!owner.ok) throw new Error(owner.message);
    const ownerHeaders = new Headers({ cookie: owner.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ") });
    const status = (headers: Headers) => pairingStatus(new Request(`${base}/onboarding/pairing-status`, { headers }), authService, presence);

    expect((await status(new Headers())).status).toBe(401);
    const before = await status(ownerHeaders);
    expect(before.headers.get("cache-control")).toBe("no-store");
    expect(await before.json()).toEqual({ pairedPhones: [] });

    const session = await authService.auth.api.getSession({ headers: ownerHeaders });
    if (session === null) throw new Error("Owner session was not readable.");
    const pairing = await authService.createCompanionPairing(session.user.id);
    const redeemed = await authService.auth.handler(new Request(`${base}/api/auth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Fairth Companion/test" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: new URL(pairing.pairingUri).searchParams.get("device_code"),
        client_id: authService.companionClientId,
      }),
    }));
    expect(redeemed.status).toBe(200);
    expect(await (await status(ownerHeaders)).json()).toEqual({ pairedPhones: [] });

    const phone = authService.activeSessions(session.user.id).find((active) => active.token !== session.session.token);
    if (phone === undefined) throw new Error("The phone has no session.");
    await presence.touch(phone.token);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await utimes(join(root, "companion-presence", createHash("sha256").update(phone.token).digest("hex")), twoHoursAgo, twoHoursAgo);
    expect(await (await status(ownerHeaders)).json()).toEqual({ pairedPhones: [phone.id] });

    await authService.revokeSession(session.user.id, phone.id);
    expect(await (await status(ownerHeaders)).json()).toEqual({ pairedPhones: [] });
  } finally {
    authService.close();
    await rm(root, { recursive: true, force: true });
  }
});
