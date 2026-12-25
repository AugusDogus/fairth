import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ImportListInput } from "@fairth/android-rpc";
import { TRPCClientError } from "@trpc/client";
import { createAuthService } from "../auth";
import type { Config } from "../config";
import { consentRequest, oauthRedirectUrl, signedOAuthQuery, type PageSearchParams } from "../oauth-pages";
import { createCompanionPresence } from "../presence";
import { createUploadStorage } from "../storage";
import { createMcpEndpoint, protectedResourceMetadataUrl } from "./http";
import { maxInlineBytes, type AndroidApi, type FairthMcpContext } from "./server";
import { createUploadLinks } from "./upload-link";

const base = "http://127.0.0.1:3000";
const resource = `${base}/api/mcp`;
const callback = "http://127.0.0.1:43123/callback";
const password = "correct horse battery staple";

/** What Next.js hands a page: repeated parameters become arrays. */
function pageParams(url: URL): PageSearchParams {
  const params: Record<string, string | string[]> = {};
  for (const [key, value] of url.searchParams) {
    const existing = params[key];
    params[key] = existing === undefined ? value : [...(typeof existing === "string" ? [existing] : existing), value];
  }
  return params;
}

function fakeAndroid(calls: string[]): AndroidApi {
  return {
    status: async () => {
      calls.push("status");
      return {
        automaticReady: true,
        googleAccountReady: false,
        steps: [
          { id: "android", label: "Android", detail: "Booted.", state: "complete" },
          { id: "google_account", label: "Google account", detail: "No account yet.", state: "action_required", action: "open_google_account" },
        ],
      };
    },
    progress: async () => ({ imports: { pending: 1, imported: 1510, failed: 2, duplicate: 0 }, googlePhotos: { state: "idle", detail: "Backup is complete." } }),
    openGoogleAccount: async () => ({ ok: true }),
    configurePhotos: async () => {
      calls.push("configurePhotos");
      return { ok: true };
    },
    reconcileProvisioning: async () => ({ ok: false, message: "PixelMask APK is missing from artifacts/apks." }),
    listImports: async (input: ImportListInput) => {
      calls.push(`listImports:${JSON.stringify(input)}`);
      return { imports: [{ sha256: "a".repeat(64), filename: "IMG_1.jpg", status: "failed", attempts: 8, error: "adb push failed" }] };
    },
    retryFailedImports: async (sha256) => {
      calls.push(`retry:${sha256 ?? "all"}`);
      return { retrying: sha256 === undefined ? 2 : 1 };
    },
  };
}

type FixtureOptions = Readonly<{
  maxUploadBytes?: number;
  android?: Partial<AndroidApi>;
  fetchFile?: FairthMcpContext["fetchFile"];
}>;

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "fairth-mcp-"));
  const config: Config = {
    host: "127.0.0.1",
    port: 1,
    incomingRoot: root,
    authDataRoot: join(root, "auth"),
    androidWorkerUrl: "http://127.0.0.1:3001",
    androidViewerUrl: "https://viewer.example/vnc.html",
    publicBaseUrl: base,
    maxUploadBytes: options.maxUploadBytes ?? 1024 * 1024,
    chunkBytes: 4,
    mcpResource: resource,
  };
  const storage = createUploadStorage(config);
  await storage.initialize();
  const authService = await createAuthService(config);
  const setupUrl = authService.ownerSetupUrl();
  const token = setupUrl === undefined ? null : new URL(setupUrl).searchParams.get("token");
  if (token === null) throw new Error("Owner setup token missing.");
  const owner = await authService.createOwner({ token, name: "Owner", email: "owner@example.com", password });
  if (!owner.ok) throw new Error(owner.message);
  const ownerCookie = owner.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
  const session = await authService.auth.api.getSession({ headers: new Headers({ cookie: ownerCookie }) });
  if (session === null) throw new Error("Owner session missing.");
  const calls: string[] = [];
  const uploadLinks = createUploadLinks(authService.derivedKey("mcp-upload-link/v1"));
  const endpoint = createMcpEndpoint({
    resource,
    authService,
    context: {
      config,
      authService,
      android: { ...fakeAndroid(calls), ...options.android },
      storage,
      presence: createCompanionPresence(config.authDataRoot),
      uploadLinks,
      ...(options.fetchFile === undefined ? {} : { fetchFile: options.fetchFile }),
    },
  });
  const authHandler = (path: string, init?: RequestInit) => authService.auth.handler(new Request(`${base}/api/auth${path}`, init));

  /** Walks the browser flow an MCP client starts: register, sign in, consent, and exchange the code. */
  async function connect(scope: string, clientName = "Test agent") {
    const registration = await authHandler("/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [callback], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });
    expect(registration.status).toBe(201);
    const client = await registration.json() as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
    for (const [key, value] of Object.entries({
      response_type: "code", client_id: client.client_id, redirect_uri: callback, scope, state: "state-1",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource,
    })) authorize.searchParams.set(key, value);

    // Not signed in: the provider sends the browser to Fairth's sign-in page with a signed request.
    const toLogin = await authService.auth.handler(new Request(authorize));
    const loginUrl = new URL(toLogin.headers.get("location") ?? "", base);
    expect(loginUrl.pathname).toBe("/login");
    const loginQuery = signedOAuthQuery(pageParams(loginUrl));
    expect(loginQuery).toBeDefined();

    // The sign-in action passes the signed request along, and sign-in continues to consent.
    // Better Auth's sign-in body type omits the field the OAuth provider's hook reads, as the action's spread does.
    const signInBody = { email: "owner@example.com", password, oauth_query: loginQuery };
    const signIn = await authService.auth.api.signInEmail({ body: signInBody, headers: new Headers(), returnHeaders: true });
    const consentUrl = new URL(oauthRedirectUrl(signIn.response) ?? "", base);
    expect(consentUrl.pathname).toBe("/consent");
    const cookie = signIn.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");

    const consentQuery = signedOAuthQuery(pageParams(consentUrl));
    if (consentQuery === undefined) throw new Error("Consent page has no signed request.");
    const described = await consentRequest(authService, consentQuery, new Headers({ cookie }));
    expect(described).toMatchObject({ ok: true, client: { name: clientName, redirectHost: "127.0.0.1:43123" } });

    // The consent action posts the decision; the provider answers with the client's callback.
    const decision = await authHandler("/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: base },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    });
    const code = new URL(oauthRedirectUrl(await decision.json()) ?? "").searchParams.get("code");
    expect(code).not.toBeNull();
    const tokenResponse = await authHandler("/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: code ?? "", redirect_uri: callback, client_id: client.client_id, code_verifier: verifier, resource }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json() as { access_token: string; refresh_token: string; scope: string };
    return { clientId: client.client_id, ...tokens };
  }

  let rpcId = 0;
  async function rpc(accessToken: string | undefined, method: string, params: Record<string, unknown> = {}) {
    const response = await endpoint(new Request(resource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }));
    const text = await response.text();
    const json = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? "null";
    return { status: response.status, headers: response.headers, body: JSON.parse(json) as { result?: Record<string, unknown>; error?: unknown } };
  }

  async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}) {
    const { body } = await rpc(accessToken, "tools/call", { name, arguments: args });
    return body.result as { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
  }

  return {
    authService, calls, config, connect, callTool, rpc, root, storage, uploadLinks, userId: session.user.id,
    cleanup: async () => {
      authService.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("MCP over OAuth", () => {
  test("with MCP off, every OAuth endpoint is closed while owner sign-in keeps working", async () => {
    const root = await mkdtemp(join(tmpdir(), "fairth-mcp-off-"));
    const authService = await createAuthService({
      host: "127.0.0.1", port: 1, incomingRoot: root, authDataRoot: join(root, "auth"), androidWorkerUrl: "http://127.0.0.1:3001",
      androidViewerUrl: "http://localhost:6080/vnc.html", publicBaseUrl: "http://192.168.1.10:3000", maxUploadBytes: 1, chunkBytes: 1, mcpResource: undefined,
    });
    try {
      const call = (path: string, init?: RequestInit) => authService.auth.handler(new Request(`http://192.168.1.10:3000/api/auth${path}`, init));
      const register = await call("/oauth2/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: "none" }) });
      expect(register.status).toBe(404);
      expect((await call("/oauth2/authorize?client_id=x&response_type=code")).status).toBe(404);
      expect((await call("/oauth2/token", { method: "POST" })).status).toBe(404);
      expect((await call("/token")).status).toBe(404);
      const setup = authService.ownerSetupUrl();
      const token = setup === undefined ? null : new URL(setup).searchParams.get("token");
      expect((await authService.createOwner({ token: token ?? "", name: "Owner", email: "owner@example.com", password })).ok).toBe(true);
    } finally {
      authService.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an approved client lists tools and calls them with the owner's access", async () => {
    const f = await fixture();
    try {
      const { access_token: token, scope } = await f.connect("fairth:read fairth:manage fairth:upload offline_access");
      expect(scope.split(" ").sort()).toEqual(["fairth:manage", "fairth:read", "fairth:upload", "offline_access"]);

      const init = await f.rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(init.status).toBe(200);
      expect(init.body.result).toMatchObject({ serverInfo: { name: "fairth" } });

      const listed = await f.rpc(token, "tools/list");
      const names = (listed.body.result?.tools as { name: string }[]).map((tool) => tool.name).sort();
      expect(names).toEqual([
        "approve_device", "configure_photos", "create_pairing_link", "create_upload_link", "get_progress", "get_status",
        "list_devices", "list_imports", "open_google_account", "reconcile_provisioning", "retry_failed_imports", "revoke_device", "upload_media",
      ]);

      const status = await f.callTool(token, "get_status");
      expect(status.isError).toBeUndefined();
      expect(status.content[0]?.text).toContain("Google account: action required");
      expect(status.structuredContent).toMatchObject({ googleAccountReady: false, viewer_url: "https://viewer.example/vnc.html" });

      expect((await f.callTool(token, "get_progress")).content[0]?.text).toContain("2 failed");
      const imports = await f.callTool(token, "list_imports", { status: "failed", sha256: "A".repeat(64) });
      expect(imports.structuredContent).toMatchObject({ imports: [{ filename: "IMG_1.jpg" }] });
      expect(f.calls).toContain(`listImports:${JSON.stringify({ limit: 50, status: "failed", sha256: "a".repeat(64) })}`);
      expect((await f.callTool(token, "retry_failed_imports")).structuredContent).toEqual({ retrying: 2 });
      const provisioning = await f.callTool(token, "reconcile_provisioning");
      expect(provisioning.isError).toBe(true);
      expect(provisioning.content[0]?.text).toContain("PixelMask APK is missing");

      const pairing = await f.callTool(token, "create_pairing_link");
      expect(String(pairing.structuredContent?.pairing_uri)).toStartWith("fairth://pair?");
      expect(pairing.structuredContent?.onboarding_url).toBe(`${base}/onboarding`);
      expect((await f.callTool(token, "list_devices")).structuredContent).toEqual({ devices: [] });
      expect((await f.callTool(token, "revoke_device", { device_id: "nope" })).isError).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  test("tools refuse scopes the owner did not approve, without acting", async () => {
    const f = await fixture();
    try {
      const { access_token: token } = await f.connect("fairth:read offline_access");
      // The HTTP layer answers 403 insufficient_scope, so the client can ask the owner for more access.
      const upload = await f.rpc(token, "tools/call", { name: "upload_media", arguments: { data_base64: Buffer.from("jpeg").toString("base64"), filename: "a.jpg" } });
      expect(upload.status).toBe(403);
      expect(upload.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
      expect(upload.headers.get("www-authenticate")).toContain("fairth:upload");
      const manage = await f.rpc(token, "tools/call", { name: "configure_photos", arguments: {} });
      expect(manage.status).toBe(403);
      expect(f.calls).not.toContain("configurePhotos");
      expect(await readdir(join(f.root, "ready"))).toEqual([]);
      expect((await f.callTool(token, "get_status")).isError).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });

  test("requests without a valid token are challenged, and disconnecting a client cuts it off", async () => {
    const f = await fixture();
    try {
      const anonymous = await f.rpc(undefined, "tools/list");
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("www-authenticate")).toContain(`resource_metadata="${protectedResourceMetadataUrl(resource)}"`);
      expect((await f.rpc("not-a-token", "tools/list")).status).toBe(401);

      const { access_token: token, clientId } = await f.connect("fairth:read offline_access", "Executor");
      expect((await f.rpc(token, "tools/list")).status).toBe(200);
      const [client] = f.authService.connectedClients(f.userId);
      expect(client).toMatchObject({ clientId, name: "Executor", scopes: ["fairth:read", "offline_access"] });

      // A registration nobody approved is removed after a day; an approved one stays.
      const stray = await f.authService.auth.handler(new Request(`${base}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Stray", redirect_uris: [callback], token_endpoint_auth_method: "none" }),
      }));
      expect(stray.status).toBe(201);
      expect(f.authService.purgeUnapprovedClients()).toBe(0);
      expect(f.authService.purgeUnapprovedClients(Date.now() + 25 * 60 * 60 * 1000)).toBe(1);
      expect((await f.rpc(token, "tools/list")).status).toBe(200);

      expect(f.authService.disconnectClient(f.userId, client!.id)).toBe(true);
      const after = await f.rpc(token, "tools/list");
      expect(after.status).toBe(401);
      expect(after.headers.get("www-authenticate")).toContain("disconnected");
      expect(f.authService.connectedClients(f.userId)).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  test("a refreshed token keeps working, and a stale rotated copy is refused without revoking the grant", async () => {
    const f = await fixture();
    try {
      const first = await f.connect("fairth:read offline_access");
      const { Database } = await import("bun:sqlite");
      const refresh = (token: string) => f.authService.auth.handler(new Request(`${base}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: first.clientId, resource }),
      }));
      const second = await (await refresh(first.refresh_token)).json() as { access_token: string; refresh_token: string };
      expect((await f.rpc(second.access_token, "tools/list")).status).toBe(200);
      // A sibling instance presenting the copy just rotated gets the same response back.
      expect((await refresh(first.refresh_token)).status).toBe(200);
      const third = await (await refresh(second.refresh_token)).json() as { refresh_token: string };
      expect(third.refresh_token).toBeString();
      // An instance idle past that window presents an old copy: it is refused (patched in)...
      const database = new Database(join(f.config.authDataRoot, "auth.sqlite"));
      database.run("UPDATE oauthRefreshToken SET rotationReplayExpiresAt = ? WHERE rotatedAt IS NOT NULL", [new Date(Date.now() - 1000).toISOString()]);
      database.close();
      expect((await refresh(first.refresh_token)).status).toBe(400);
      // ...without revoking the token family, so the current instance keeps working.
      expect((await refresh(third.refresh_token)).status).toBe(200);
    } finally {
      await f.cleanup();
    }
  });

  test("uploads inline media and refuses files Fairth cannot import", async () => {
    const f = await fixture();
    try {
      const { access_token: token, clientId } = await f.connect("fairth:upload offline_access");
      const bytes = Buffer.from("fake jpeg bytes");
      const result = await f.callTool(token, "upload_media", { data_base64: bytes.toString("base64"), filename: "Beach Day.JPG", captured_at: "2024-07-04T18:30:00Z" });
      expect(result.isError).toBeUndefined();
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      expect(result.structuredContent).toEqual({ filename: expect.stringContaining("Beach_Day.JPG"), sha256, size: bytes.length, status: "queued" });
      const ready = await readdir(join(f.root, "ready"));
      const manifest = JSON.parse(await readFile(join(f.root, "ready", ready.find((name) => name.endsWith(".upload.json"))!), "utf8"));
      expect(manifest).toMatchObject({ sha256, metadata: { deviceId: `mcp:${clientId}`, capturedAt: "2024-07-04T18:30:00.000Z" } });

      expect((await f.callTool(token, "upload_media", { data_base64: "AAAA", filename: "notes.txt" })).content[0]?.text).toContain("imports only these file types");
      expect((await f.callTool(token, "upload_media", { filename: "a.jpg" })).content[0]?.text).toContain("exactly one of url or data_base64");
      const local = await f.callTool(token, "upload_media", { url: "http://127.0.0.1:3000/secret.jpg" });
      expect(local.isError).toBe(true);
      expect(local.content[0]?.text).toContain("private or reserved address");
    } finally {
      await f.cleanup();
    }
  });

  test("accepts inline media up to the advertised limit and points larger files to an upload link", async () => {
    const f = await fixture({ maxUploadBytes: 2 * maxInlineBytes });
    try {
      const { access_token: token } = await f.connect("fairth:upload offline_access");
      const largest = await f.callTool(token, "upload_media", { data_base64: Buffer.alloc(maxInlineBytes, 1).toString("base64"), filename: "a.jpg" });
      expect(largest.structuredContent).toMatchObject({ size: maxInlineBytes, status: "queued" });
      const tooLarge = await f.callTool(token, "upload_media", { data_base64: Buffer.alloc(maxInlineBytes + 1, 1).toString("base64"), filename: "a.jpg" });
      expect(tooLarge.isError).toBe(true);
      expect(tooLarge.content[0]?.text).toContain("Use create_upload_link instead");
    } finally {
      await f.cleanup();
    }
  });

  test("stores the bytes of a data URL and refuses malformed or non-media inline data", async () => {
    const f = await fixture();
    try {
      const { access_token: token } = await f.connect("fairth:upload offline_access");
      expect((await f.callTool(token, "upload_media", { data_base64: "not base64!", filename: "a.jpg" })).content[0]?.text).toContain("not valid base64");
      expect((await f.callTool(token, "upload_media", { data_base64: "data:text/html;base64,AAAA", filename: "a.jpg" })).content[0]?.text).toContain("not a photo or video");
      expect(await readdir(join(f.root, "ready"))).toEqual([]);

      const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
      const result = await f.callTool(token, "upload_media", { data_base64: `data:image/jpeg;base64,${bytes.toString("base64")}` });
      expect(result.structuredContent).toEqual({
        filename: expect.stringMatching(/\.jpg$/), sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, status: "queued",
      });
    } finally {
      await f.cleanup();
    }
  });

  test("uploads from a URL whose path has a malformed percent escape", async () => {
    const f = await fixture({
      fetchFile: async (url) => ({ body: Readable.from([Buffer.from(url)]), contentType: "image/jpeg", filename: undefined, finalUrl: new URL(url) }),
    });
    try {
      const { access_token: token } = await f.connect("fairth:upload offline_access");
      const named = await f.callTool(token, "upload_media", { url: "https://host.example/1/100%.jpg", filename: "ok.jpg" });
      expect(named.structuredContent).toMatchObject({ filename: expect.stringContaining("ok.jpg"), status: "queued" });
      const unnamed = await f.callTool(token, "upload_media", { url: "https://host.example/2/100%.jpg" });
      expect(unnamed.structuredContent).toMatchObject({ filename: expect.stringMatching(/100.*\.jpg$/), status: "queued" });
    } finally {
      await f.cleanup();
    }
  });

  test("tells an error the Android worker reported from a worker that did not answer", async () => {
    const failures = [
      TRPCClientError.from({ error: { message: "The cursor is not valid.", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, stack: "secret stack" } } }),
      TRPCClientError.from(new Error("Unable to connect.")),
    ];
    const f = await fixture({ android: { listImports: async () => { throw failures.shift(); } } });
    try {
      const { access_token: token } = await f.connect("fairth:read offline_access");
      const reported = await f.callTool(token, "list_imports", { cursor: "bogus" });
      expect(reported.isError).toBe(true);
      expect(reported.content[0]?.text).toContain("The cursor is not valid.");
      expect(reported.content[0]?.text).not.toContain("did not answer");
      expect(reported.content[0]?.text).not.toContain("secret stack");
      expect((await f.callTool(token, "list_imports")).content[0]?.text).toContain("did not answer (Unable to connect.)");
    } finally {
      await f.cleanup();
    }
  });

  test("upload links are single use, bound to their file, and void after the client disconnects", async () => {
    const f = await fixture();
    try {
      const { access_token: token } = await f.connect("fairth:upload offline_access");
      const bytes = Buffer.from("a large video, honestly");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const created = await f.callTool(token, "create_upload_link", { filename: "clip.mov", size: bytes.length, sha256 });
      const uploadUrl = new URL(String(created.structuredContent?.upload_url));
      expect(uploadUrl.pathname).toStartWith("/v1/mcp-uploads/");
      const linkToken = uploadUrl.pathname.split("/").at(-1)!;

      const redeemed = f.uploadLinks.redeem(linkToken);
      if (!redeemed.ok) throw new Error(redeemed.message);
      expect(redeemed.claims).toMatchObject({ filename: "clip.mov", size: bytes.length, sha256, sub: f.userId });
      expect(f.uploadLinks.redeem(linkToken)).toEqual({ ok: false, message: expect.stringContaining("already used") });
      expect(f.uploadLinks.redeem(`${linkToken}x`)).toMatchObject({ ok: false });

      // The receiving route streams into storage with the link's size and digest.
      await expect(f.storage.acceptStream("clip.mov", {}, Readable.from([bytes.subarray(0, 5)]), { exactBytes: bytes.length, expectedSha256: sha256 })).rejects.toThrow("ended after 5 bytes");
      await expect(f.storage.acceptStream("clip.mov", {}, Readable.from([Buffer.from("x".repeat(bytes.length))]), { exactBytes: bytes.length, expectedSha256: sha256 })).rejects.toThrow("SHA-256 mismatch");
      expect((await readdir(join(f.root, "ready"))).length).toBe(0);
      const stored = await f.storage.acceptStream("clip.mov", {}, Readable.from([bytes]), { exactBytes: bytes.length, expectedSha256: sha256 });
      expect(stored).toMatchObject({ sha256, size: bytes.length });

      expect((await f.callTool(token, "create_upload_link", { filename: "clip.exe" })).isError).toBe(true);

      // The stored name is sanitized, so the command must not present it as the client's local path.
      const spaced = await f.callTool(token, "create_upload_link", { filename: "Beach Day.JPG" });
      expect(spaced.content[0]?.text).toContain("--upload-file '<path to the file>'");
      const spacedLink = f.uploadLinks.redeem(new URL(String(spaced.structuredContent?.upload_url)).pathname.split("/").at(-1) ?? "");
      expect(spacedLink).toMatchObject({ ok: true, claims: { filename: "Beach_Day.JPG" } });
    } finally {
      await f.cleanup();
    }
  });

  test("approves a waiting companion's code and signs a phone out by its device id", async () => {
    const f = await fixture();
    try {
      const { access_token: token } = await f.connect("fairth:read fairth:manage offline_access");
      const start = await f.authService.auth.handler(new Request(`${base}/api/auth/device/code`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Fairth Companion/1.0 (Pixel 8 Pro)" },
        body: JSON.stringify({ client_id: f.authService.companionClientId }),
      }));
      const challenge = await start.json() as { device_code: string; user_code: string };
      const typed = `${challenge.user_code.slice(0, 4).toLowerCase()}-${challenge.user_code.slice(4)}`;
      expect((await f.callTool(token, "approve_device", { code: "ZZZZ-ZZZZ" })).isError).toBe(true);
      expect((await f.callTool(token, "approve_device", { code: typed })).isError).toBeUndefined();
      expect((await f.callTool(token, "approve_device", { code: typed })).content[0]?.text).toContain("already approved");

      const phone = await f.authService.auth.handler(new Request(`${base}/api/auth/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Fairth Companion/1.0 (Pixel 8 Pro)" },
        body: JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: challenge.device_code, client_id: f.authService.companionClientId }),
      }));
      const phoneToken = (await phone.json() as { access_token: string }).access_token;
      const devices = (await f.callTool(token, "list_devices")).structuredContent?.devices as { device_id: string; name: string }[];
      expect(devices).toHaveLength(1);
      expect(devices[0]?.name).toBe("Fairth Companion/1.0 (Pixel 8 Pro)");
      expect(JSON.stringify(devices)).not.toContain(phoneToken);

      expect((await f.callTool(token, "revoke_device", { device_id: devices[0]!.device_id })).isError).toBeUndefined();
      expect(await f.authService.auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${phoneToken}` }) })).toBeNull();
    } finally {
      await f.cleanup();
    }
  });
});
