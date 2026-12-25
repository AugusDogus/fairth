import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POST as androidAction } from "./app/actions/android/route";
import { POST as approveAction } from "./app/actions/approve/route";
import { POST as consentAction } from "./app/actions/consent/route";
import { POST as disconnectAction } from "./app/actions/disconnect-client/route";
import { POST as loginAction } from "./app/actions/login/route";
import { POST as revokeAction } from "./app/actions/revoke/route";
import { GET as authGet, POST as authPost } from "./app/api/auth/[...all]/route";
import { POST as pairingRoute } from "./app/api/pairing/route";
import { createAuthService } from "./auth";
import { safeNext } from "./owner-http";
import { getRuntime } from "./runtime";
import { createWebRpcCaller } from "./trpc/context";
import { createUploadApi } from "./upload-api";

const base = "http://127.0.0.1:3000";
const email = "owner@example.com";
const password = "correct horse battery staple";
const environment = { INCOMING_ROOT: "", AUTH_DATA_ROOT: "", PUBLIC_BASE_URL: base, FAIRTH_MCP_ENABLED: "true" };
const previousEnvironment = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));

let root: string;
let ownerCookie: string;
let ownerUserId: string;

function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return new Request(`${base}${path}`, { method: "POST", headers: { origin: base, ...headers }, body: new URLSearchParams(fields) });
}

function errorMessage(response: Response): string | null {
  return new URL(response.headers.get("location") ?? "", base).searchParams.get("error");
}

/** Pairs a phone as onboarding does and returns the session token the companion stores. */
async function pairPhone(): Promise<string> {
  const { authService } = await getRuntime();
  const pairing = await authService.createCompanionPairing(ownerUserId);
  const response = await authPost(new Request(`${base}/api/auth/device/token`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "Fairth Companion/test" },
    body: JSON.stringify({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: new URL(pairing.pairingUri).searchParams.get("device_code"),
      client_id: authService.companionClientId,
    }),
  }));
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("access_token" in body) || typeof body.access_token !== "string") {
    throw new Error("Device token response was invalid.");
  }
  return body.access_token;
}

/** Starts an AI client's authorization and returns the signed request Fairth's sign-in page receives. */
async function signedAuthorization(): Promise<string> {
  const redirectUri = "http://127.0.0.1:43123/callback";
  const registration = await authPost(new Request(`${base}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test agent", redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  }));
  const client: unknown = await registration.json();
  if (typeof client !== "object" || client === null || !("client_id" in client) || typeof client.client_id !== "string") {
    throw new Error("Client registration was invalid.");
  }
  const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, scope: "fairth:read", state: "state-1",
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256",
    resource: `${base}/api/mcp`,
  }).toString();
  const login = new URL((await authGet(new Request(authorize))).headers.get("location") ?? "", base);
  expect(login.pathname).toBe("/login");
  return login.search.slice(1);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fairth-owner-"));
  Object.assign(process.env, environment, { INCOMING_ROOT: root, AUTH_DATA_ROOT: join(root, "auth") });
  const { authService } = await getRuntime();
  const token = new URL(authService.ownerSetupUrl() ?? base).searchParams.get("token") ?? "";
  const owner = await authService.createOwner({ token, name: "Owner", email, password });
  if (!owner.ok) throw new Error(owner.message);
  ownerCookie = owner.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";
  const session = await authService.auth.api.getSession({ headers: new Headers({ cookie: ownerCookie }) });
  if (session === null) throw new Error("Owner session was not readable.");
  ownerUserId = session.user.id;
}, 60_000);

afterAll(async () => {
  (await getRuntime()).authService.close();
  for (const [name, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

describe("safeNext", () => {
  test.each([
    "", "devices", "https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "/.//evil.example", "/a/..//evil.example",
  ])("refuses %j", (value) => {
    expect(safeNext(value)).toBe("/devices");
  });

  test.each(["/onboarding", "/device?user_code=ABCD-EFGH", "/onboarding?x=1#h"])("keeps %j", (value) => {
    expect(safeNext(value)).toBe(value);
  });
});

describe("owner sign-in form", () => {
  test("signs in, keeps the browser label, and sets only the session cookie", async () => {
    const { authService } = await getRuntime();
    const response = await loginAction(form("/actions/login", { email, password, next: "/onboarding" }, { "user-agent": "Owner browser", "x-forwarded-for": "192.0.2.1" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/onboarding");
    expect(response.headers.get("content-type")).toBeNull();
    const cookie = response.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";
    const session = await authService.ownerSession(new Headers({ cookie }));
    expect(session?.session.userAgent).toBe("Owner browser");
  });

  test("limits password guesses from one address", async () => {
    const attempt = (address: string, guess: string) => loginAction(form("/actions/login", { email, password: guess }, { "x-forwarded-for": address }));
    for (let index = 0; index < 10; index += 1) {
      expect(errorMessage(await attempt("192.0.2.2", "wrong password"))).toBe("The email or password was not accepted.");
    }
    const limited = await attempt("192.0.2.2", password);
    expect(errorMessage(limited)).toBe("Too many sign-in attempts. Wait a minute and try again.");
    expect(limited.headers.getSetCookie()).toEqual([]);
    expect((await attempt("192.0.2.3", password)).headers.get("location")).toBe("/devices");
  }, 60_000);

  test("continues an AI client's authorization to consent, and reports an expired one", async () => {
    const oauthQuery = await signedAuthorization();
    const headers = { "x-forwarded-for": "192.0.2.4" };
    const response = await loginAction(form("/actions/login", { email, password, oauth_query: oauthQuery }, headers));
    expect(new URL(response.headers.get("location") ?? "", base).pathname).toBe("/consent");

    const tampered = new URLSearchParams(oauthQuery);
    tampered.set("state", "changed");
    const expired = await loginAction(form("/actions/login", { email, password, oauth_query: tampered.toString() }, headers));
    expect(errorMessage(expired)).toBe("The AI client's authorization request expired. Start connecting it again.");
  });
});

describe("companion sessions", () => {
  test("upload but cannot act as the owner", async () => {
    const { authService, config, storage } = await getRuntime();
    const bearer = { authorization: `Bearer ${await pairPhone()}` };
    const api = createUploadApi(config, storage, authService);
    expect((await api.getSession(new Request(`${base}/v1/uploads/not-found`, { headers: bearer }), "not-found")).status).toBe(400);

    expect(await authService.ownerSession(new Headers(bearer))).toBeNull();
    expect((await pairingRoute(form("/api/pairing", {}, bearer))).status).toBe(401);
    expect((await authGet(new Request(`${base}/api/auth/list-sessions`, { headers: bearer }))).status).toBe(403);
    await expect(createWebRpcCaller(new Headers(bearer)).then((caller) => caller.android.reconcileProvisioning())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    for (const [action, path] of [
      [androidAction, "/actions/android"],
      [approveAction, "/actions/approve"],
      [consentAction, "/actions/consent"],
      [disconnectAction, "/actions/disconnect-client"],
      [revokeAction, "/actions/revoke"],
    ] as const) {
      const response = await action(form(path, {}, bearer));
      expect(new URL(response.headers.get("location") ?? "", base).pathname).toBe("/login");
    }
  });

  test("are revoked by the owner by session id", async () => {
    const { authService } = await getRuntime();
    const token = await pairPhone();
    const id = authService.activeSessions(ownerUserId).find((session) => session.token === token)?.id ?? "";
    const response = await revokeAction(form("/actions/revoke", { sessionId: id }, { cookie: ownerCookie }));
    expect(response.headers.get("location")).toBe("/devices");
    expect(await authService.auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${token}` }) })).toBeNull();
    const repeated = await revokeAction(form("/actions/revoke", { sessionId: id }, { cookie: ownerCookie }));
    expect(errorMessage(repeated)).toBe("The session could not be revoked. Reload the page and try again.");
  });

  test("paired before session kinds existed keep uploading, and the owner stays signed in", async () => {
    const { config } = await getRuntime();
    const token = await pairPhone();
    const database = new Database(join(config.authDataRoot, "auth.sqlite"));
    database.run("ALTER TABLE session DROP COLUMN kind");
    database.close();
    const upgraded = await createAuthService(config);
    try {
      const phone = new Headers({ authorization: `Bearer ${token}` });
      expect(await upgraded.auth.api.getSession({ headers: phone })).not.toBeNull();
      expect(await upgraded.ownerSession(phone)).toBeNull();
      expect(await upgraded.ownerSession(new Headers({ cookie: ownerCookie }))).not.toBeNull();
    } finally {
      upgraded.close();
    }
  });
});
