import { describe, expect, test } from "bun:test";
import { beginEnrollment, completeEnrollment, pairedSettings, parsePairingScan, type EnrollmentRedemption } from "./enrollment";
import { defaultSettings } from "./types";

const now = 1_800_000_000_000;
const deviceCode = "abcdefghijklmnopqrstuvwxyz0123456789ABCD";

function pairingUri(overrides: Readonly<Record<string, string>> = {}): string {
  const uri = new URL("fairth://pair");
  const values = {
    v: "1",
    endpoint: "https://fairth.example.ts.net:3443",
    device_code: deviceCode,
    expires_at: String(now + 30 * 60 * 1000),
    interval: "5",
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) uri.searchParams.set(key, value);
  return uri.toString();
}

describe("companion QR pairing", () => {
  test("parses a valid short-lived challenge", () => {
    expect(parsePairingScan(pairingUri(), now)).toEqual({
      ok: true,
      redemption: {
        baseUrl: "https://fairth.example.ts.net:3443",
        deviceCode,
        expiresAt: now + 30 * 60 * 1000,
        intervalSeconds: 5,
      },
    });
  });

  test("rejects unrelated and expired QR codes", () => {
    expect(parsePairingScan("https://example.com", now)).toEqual({
      ok: false,
      message: "That is not a Fairth pairing QR code.",
    });
    expect(parsePairingScan(pairingUri({ expires_at: String(now - 1) }), now)).toEqual({
      ok: false,
      message: "This Fairth QR code expired. Create a new code on the onboarding page.",
    });
  });

  test("rejects appliance addresses containing credentials", () => {
    expect(parsePairingScan(pairingUri({ endpoint: "https://owner:secret@fairth.example.ts.net" }), now)).toEqual({
      ok: false,
      message: "This Fairth QR code contains an invalid appliance address.",
    });
  });
});

describe("settings after pairing", () => {
  const settings = {
    ...defaultSettings,
    primaryEndpoint: "https://fairth.example/",
    lanEndpoint: "http://unraid.local:3000",
    wifiOnly: false,
    automaticSync: true,
  };

  test("keeps the LAN address when the appliance address is unchanged", () => {
    expect(pairedSettings(settings, "https://fairth.example")).toEqual({
      ...settings,
      primaryEndpoint: "https://fairth.example",
    });
  });

  test("drops the old LAN address when pairing with a different appliance", () => {
    expect(pairedSettings(settings, "https://new.example")).toEqual({
      ...settings,
      primaryEndpoint: "https://new.example",
      lanEndpoint: "",
    });
  });
});

async function withAppliance(
  respond: (attempt: number) => Response | Promise<Response>,
  run: (baseUrl: string, requestTimes: readonly number[]) => Promise<void>,
): Promise<void> {
  const requestTimes: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      requestTimes.push(Date.now());
      return respond(requestTimes.length);
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}`, requestTimes);
  } finally {
    await server.stop(true);
  }
}

function redemption(baseUrl: string, intervalSeconds: number): EnrollmentRedemption {
  return { baseUrl, deviceCode, expiresAt: Date.now() + 60_000, intervalSeconds };
}

const approved = () => Response.json({ access_token: "session-token", token_type: "Bearer", expires_in: 60, scope: "upload" });
const pending = () => Response.json({ error: "authorization_pending", error_description: "Pending" }, { status: 400 });
const hang = () => new Promise<Response>(() => undefined);

describe("companion enrollment", () => {
  test("redeems an approved code without waiting for the polling interval", async () => {
    await withAppliance(approved, async (baseUrl, requestTimes) => {
      const startedAt = Date.now();
      expect(await completeEnrollment(redemption(baseUrl, 4), "pixel")).toEqual({ ok: true, token: "session-token" });
      expect(requestTimes).toHaveLength(1);
      expect((requestTimes[0] ?? Infinity) - startedAt).toBeLessThan(3_000);
    });
  });

  test("waits for the polling interval after a pending response", async () => {
    await withAppliance((attempt) => attempt === 1 ? pending() : approved(), async (baseUrl, requestTimes) => {
      expect(await completeEnrollment(redemption(baseUrl, 1), "pixel")).toEqual({ ok: true, token: "session-token" });
      expect(requestTimes).toHaveLength(2);
      expect((requestTimes[1] ?? 0) - (requestTimes[0] ?? 0)).toBeGreaterThanOrEqual(950);
    });
  });

  test("stops polling once pairing is cancelled", async () => {
    let active = true;
    await withAppliance(() => {
      active = false;
      return pending();
    }, async (baseUrl, requestTimes) => {
      expect((await completeEnrollment(redemption(baseUrl, 1), "pixel", { isActive: () => active })).ok).toBe(false);
      expect(requestTimes).toHaveLength(1);
    });
  });

  test("gives up on an appliance that accepts a request but never answers", async () => {
    await withAppliance(hang, async (baseUrl) => {
      const expected = "Your appliance did not answer in time. Get a new pairing code and try again.";
      await expect(beginEnrollment(baseUrl, 100)).rejects.toThrow(expected);
      await expect(completeEnrollment(redemption(baseUrl, 1), "pixel", { requestTimeoutMs: 100 })).rejects.toThrow(expected);
    });
  });
});
