import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { isAPIError } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { bearer, deviceAuthorization, jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import type { Config } from "./config";
import { supportedScopes } from "./mcp/scopes";

const secretFilename = "better-auth.secret";
const ownerSetupFilename = "owner-setup.token";
const companionClientId = "fairth-companion";
const mcpAccessTokenSeconds = 60 * 60;
const mcpRefreshTokenSeconds = 30 * 24 * 60 * 60;
const unapprovedClientSeconds = 24 * 60 * 60;
/** Stands in for the MCP resource while MCP is off, when every OAuth endpoint is disabled. */
const disabledMcpResource = "http://127.0.0.1/api/mcp";

type OwnerSetupState =
  | Readonly<{ kind: "open"; token: string }>
  | Readonly<{ kind: "creating"; token: string }>
  | Readonly<{ kind: "closed" }>;

export type OwnerSetupResult =
  | Readonly<{ ok: true; headers: Headers }>
  | Readonly<{ ok: false; code: "closed" | "invalid_token" | "in_progress" | "invalid_owner"; message: string }>;

export type CompanionPairing = Readonly<{
  expiresAt: number;
  pairingUri: string;
}>;

type ActiveSession = Readonly<{
  id: string;
  createdAt: string;
  expiresAt: string;
  token: string;
  userAgent: string | null;
}>;

export type DeviceApprovalResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; message: string }>;

/** An MCP client the owner has approved, read from Better Auth's OAuth provider tables. */
export type ConnectedClient = Readonly<{
  /** The consent id, which is what the owner disconnects. */
  id: string;
  clientId: string;
  name: string;
  /** Where the client says it lives. Registrant-chosen, so only https links are kept. */
  uri: string | undefined;
  scopes: readonly string[];
  connectedAt: string;
  /** When the client last refreshed its access, about hourly while in use. */
  lastUsedAt: string | undefined;
}>;

type ConsentRow = Readonly<{ id: string; clientId: string; name: string | null; uri: string | null; scopes: string; createdAt: string }>;

function scopeList(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    // Better Auth's adapter JSON-encodes string arrays; tolerate a second encoding.
    const list: unknown = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return value.split(" ").filter(Boolean);
  }
}

/** Device codes are shown as XXXX-XXXX; people type them with or without the dash, in any case. */
export function normalizeUserCode(userCode: string): string {
  return userCode.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

type DeviceCodeChallenge = Readonly<{
  deviceCode: string;
  expiresIn: number;
  interval: number;
  userCode: string;
}>;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

async function readSecret(path: string): Promise<string | undefined> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    return value.length >= 32 ? value : undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function persistentSecret(path: string): Promise<string> {
  const existing = await readSecret(path);
  if (existing !== undefined) return existing;
  const generated = randomBytes(48).toString("base64url");
  try {
    await writeFile(path, `${generated}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return generated;
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    const raced = await readSecret(path);
    if (raced === undefined) throw new Error(`Persistent secret at ${path} is invalid. Remove it and restart the service.`);
    return raced;
  }
}

function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function deviceCodeChallenge(value: unknown): DeviceCodeChallenge {
  if (typeof value !== "object" || value === null) {
    throw new Error("The device authorization service returned an invalid challenge.");
  }
  const record = Object.fromEntries(Object.entries(value));
  if (
    typeof record.device_code !== "string"
    || typeof record.user_code !== "string"
    || typeof record.expires_in !== "number"
    || typeof record.interval !== "number"
  ) {
    throw new Error("The device authorization service returned an incomplete challenge.");
  }
  return {
    deviceCode: record.device_code,
    expiresIn: record.expires_in,
    interval: record.interval,
    userCode: record.user_code,
  };
}

/**
 * Better Auth 1.7.0 to 1.7.2 created a required account.issuer column and a unique index on it. Later
 * versions never write it, so they refuse to start against such a database. Fairth installs created
 * on those versions drop both, as the Better Auth 1.7 upgrade guide directs for SQLite. Fairth only
 * has email and password accounts, so no sign-in connections share a row.
 */
export function removeLegacyAccountIssuer(database: Database): boolean {
  const columns = database.query<{ name: string }, []>("SELECT name FROM pragma_table_info('account')").all();
  if (!columns.some((column) => column.name === "issuer")) return false;
  database.transaction(() => {
    database.run('DROP INDEX IF EXISTS "account_issuer_accountId_uidx"');
    database.run('ALTER TABLE "account" DROP COLUMN "issuer"');
  })();
  console.log(JSON.stringify({ level: "info", event: "auth_schema_migrated", change: "removed account.issuer from Better Auth 1.7.0-1.7.2" }));
  return true;
}

/**
 * Sessions created before Fairth recorded their kind are told apart by the user agent the companion
 * sends when it pairs, so paired phones keep uploading and the owner stays signed in.
 */
function classifyLegacySessions(database: Database): void {
  database.run("UPDATE session SET kind = CASE WHEN userAgent LIKE 'Fairth Companion/%' THEN 'companion' ELSE 'owner' END WHERE kind IS NULL");
}

export async function createAuthService(config: Config) {
  await mkdir(config.authDataRoot, { recursive: true });
  const configuredSecret = process.env.BETTER_AUTH_SECRET?.trim();
  const secret = configuredSecret === undefined || configuredSecret.length === 0
    ? await persistentSecret(join(config.authDataRoot, secretFilename))
    : configuredSecret;
  if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters when explicitly configured.");

  const database = new Database(join(config.authDataRoot, "auth.sqlite"), { create: true });
  removeLegacyAccountIssuer(database);
  const mcpPlugin = mcp({
    loginPage: "/login",
    consentPage: "/consent",
    resource: config.mcpResource ?? disabledMcpResource,
    scopes: [...supportedScopes],
    // MCP clients register themselves (RFC 7591) as public clients using PKCE; the owner approves each one.
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    // CLI agents return to an http://localhost callback, which only native clients may use; web
    // clients such as Executor return to their own HTTPS origin.
    clientRegistrationDefaultApplicationType: "infer",
    accessTokenExpiresIn: mcpAccessTokenSeconds,
    refreshTokenExpiresIn: mcpRefreshTokenSeconds,
    // Clients such as Executor run several instances from one stored grant, each refreshing its own
    // copy. A sibling presenting a token rotated while that rotation's access token is still live
    // gets the same response instead of revoking every token for the client.
    refreshTokenReuseInterval: mcpAccessTokenSeconds,
    // An idle instance can hold a copy rotated hours ago and present it when it reconnects. Refuse
    // that copy alone for a day after its rotation (patched in). Later reuse still revokes the family.
    refreshTokenSupersededInterval: 24 * 60 * 60,
  });
  const disabledPaths = [
    // MCP access tokens are signed with the JWT plugin's key, so sessions must never mint JWTs.
    "/token",
    ...(config.mcpResource === undefined ? Object.values(mcpPlugin.endpoints).map((endpoint) => endpoint.path) : []),
  ];
  const auth = betterAuth({
    appName: "Fairth",
    baseURL: config.publicBaseUrl,
    database,
    secret,
    trustedOrigins: [config.publicBaseUrl],
    disabledPaths,
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 12,
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/device/code": { window: 60, max: 10 },
        "/device/token": { window: 60, max: 20 },
        "/sign-in/email": { window: 60, max: 10 },
        "/oauth2/register": { window: 60, max: 10 },
        "/oauth2/token": { window: 60, max: 60 },
      },
    },
    session: {
      expiresIn: 365 * 24 * 60 * 60,
      updateAge: 7 * 24 * 60 * 60,
      additionalFields: {
        // "owner" or "companion". Companion sessions can upload media but not manage the appliance.
        kind: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => ({
            data: { ...session, kind: context?.path === "/device/token" ? "companion" : "owner" },
          }),
        },
      },
    },
    advanced: {
      useSecureCookies: new URL(config.publicBaseUrl).protocol === "https:",
    },
    plugins: [
      deviceAuthorization({
        expiresIn: "30m",
        interval: "5s",
        userCodeLength: 8,
        verificationUri: `${config.publicBaseUrl}/device`,
        validateClient: (clientId) => clientId === companionClientId,
      }),
      bearer(),
      jwt({ disableSettingJwtHeader: true }),
      mcpPlugin,
    ],
  });

  const migrations = await getMigrations(auth.options);
  await migrations.runMigrations();
  classifyLegacySessions(database);
  const activeSessionStatement = database.query<ActiveSession, [string, string]>(`
    SELECT id, createdAt, expiresAt, token, userAgent
    FROM session
    WHERE userId = ?
      AND expiresAt > ?
    ORDER BY createdAt DESC
  `);

  const sessionByIdStatement = database.query<{ token: string }, [string, string]>("SELECT token FROM session WHERE id = ? AND userId = ?");
  const pendingDeviceCodeStatement = database.query<{ id: string; status: string; expiresAt: string; clientId: string | null }, [string]>(
    "SELECT id, status, expiresAt, clientId FROM deviceCode WHERE userCode = ?",
  );
  const approveDeviceCodeStatement = database.query<unknown, [string, string]>(
    "UPDATE deviceCode SET status = 'approved', userId = ? WHERE id = ? AND status = 'pending'",
  );
  const consentsStatement = database.query<ConsentRow, [string]>(`
    SELECT oauthConsent.id, oauthConsent.clientId, oauthClient.name, oauthClient.uri, oauthConsent.scopes, oauthConsent.createdAt
    FROM oauthConsent
    JOIN oauthClient ON oauthClient.clientId = oauthConsent.clientId
    WHERE oauthConsent.userId = ?
    ORDER BY oauthConsent.createdAt DESC
  `);
  const lastRefreshStatement = database.query<{ clientId: string; lastUsedAt: string }, [string]>(
    "SELECT clientId, MAX(createdAt) AS lastUsedAt FROM oauthRefreshToken WHERE userId = ? GROUP BY clientId",
  );
  const consentExistsStatement = database.query<{ found: number }, [string, string]>(
    "SELECT 1 AS found FROM oauthConsent WHERE userId = ? AND clientId = ? LIMIT 1",
  );
  const consentClientStatement = database.query<{ clientId: string }, [string, string]>(
    "SELECT clientId FROM oauthConsent WHERE id = ? AND userId = ?",
  );
  // Anyone who can reach Fairth may register an MCP client; only the owner's consent makes it useful.
  const abandonedClientsCondition = `
    createdAt < ?1
    AND clientId NOT IN (SELECT clientId FROM oauthConsent)
    AND clientId NOT IN (SELECT clientId FROM oauthRefreshToken)
  `;
  const purgeAbandonedClients = database.transaction((cutoff: string): number => {
    database.query(`DELETE FROM oauthClientResource WHERE clientId IN (SELECT clientId FROM oauthClient WHERE ${abandonedClientsCondition})`).run(cutoff);
    return database.query(`DELETE FROM oauthClient WHERE ${abandonedClientsCondition}`).run(cutoff).changes;
  });
  const disconnectClient = database.transaction((userId: string, clientId: string) => {
    database.query("DELETE FROM oauthAccessToken WHERE userId = ? AND clientId = ?").run(userId, clientId);
    database.query("DELETE FROM oauthRefreshToken WHERE userId = ? AND clientId = ?").run(userId, clientId);
    database.query("DELETE FROM oauthConsent WHERE userId = ? AND clientId = ?").run(userId, clientId);
  });

  const ownerRow = database.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM user").get();
  const setupTokenPath = join(config.authDataRoot, ownerSetupFilename);
  let setupState: OwnerSetupState;
  if ((ownerRow?.count ?? 0) > 0) {
    setupState = { kind: "closed" };
    await rm(setupTokenPath, { force: true });
  } else {
    setupState = { kind: "open", token: await persistentSecret(setupTokenPath) };
  }

  function ownerSetupUrl(): string | undefined {
    if (setupState.kind === "closed") return undefined;
    const url = new URL("/setup", config.publicBaseUrl);
    url.searchParams.set("token", setupState.token);
    return url.toString();
  }

  async function createOwner(input: Readonly<{ token: string; name: string; email: string; password: string }>): Promise<OwnerSetupResult> {
    if (setupState.kind === "closed") return { ok: false, code: "closed", message: "The Fairth owner has already been created. Sign in instead." };
    if (!equalSecret(input.token, setupState.token)) return { ok: false, code: "invalid_token", message: "This owner setup link is invalid or expired." };
    if (setupState.kind === "creating") return { ok: false, code: "in_progress", message: "Owner setup is already in progress. Wait a moment and retry." };

    const token = setupState.token;
    setupState = { kind: "creating", token };
    try {
      const result = await auth.api.signUpEmail({
        body: {
          name: input.name.trim(),
          email: input.email.trim().toLowerCase(),
          password: input.password,
        },
        returnHeaders: true,
      });
      setupState = { kind: "closed" };
      await rm(setupTokenPath, { force: true });
      return { ok: true, headers: result.headers };
    } catch (error) {
      setupState = { kind: "open", token };
      if (isAPIError(error)) return { ok: false, code: "invalid_owner", message: error.message };
      throw error;
    }
  }

  /**
   * Approves a pending companion device code for the owner, as the /device page does after the
   * owner confirms it. Shared by pairing and by MCP clients, which act without a browser session.
   */
  function approveDeviceCode(userId: string, userCode: string): DeviceApprovalResult {
    const record = pendingDeviceCodeStatement.get(userCode) ?? pendingDeviceCodeStatement.get(normalizeUserCode(userCode));
    if (record === null || record.clientId !== companionClientId) {
      return { ok: false, message: "No companion is waiting with that code. Check the code shown in the Fairth app and try again." };
    }
    if (new Date(record.expiresAt).getTime() < Date.now()) {
      return { ok: false, message: "That code has expired. Start pairing again in the Fairth app to get a new code." };
    }
    if (record.status !== "pending") return { ok: false, message: "That code was already approved or denied." };
    approveDeviceCodeStatement.run(userId, record.id);
    return { ok: true };
  }

  async function createCompanionPairing(userId: string): Promise<CompanionPairing> {
    const response = await auth.handler(new Request(new URL("/api/auth/device/code", config.publicBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Fairth web pairing" },
      body: JSON.stringify({ client_id: companionClientId, scope: "upload" }),
    }));
    if (!response.ok) throw new Error(`The device authorization service rejected the pairing request with status ${response.status}.`);
    const challenge = deviceCodeChallenge(await response.json());
    const approval = approveDeviceCode(userId, challenge.userCode);
    if (!approval.ok) throw new Error(approval.message);

    const expiresAt = Date.now() + challenge.expiresIn * 1000;
    const pairingUri = new URL("fairth://pair");
    pairingUri.searchParams.set("v", "1");
    pairingUri.searchParams.set("endpoint", config.publicBaseUrl);
    pairingUri.searchParams.set("device_code", challenge.deviceCode);
    pairingUri.searchParams.set("expires_at", String(expiresAt));
    pairingUri.searchParams.set("interval", String(challenge.interval));
    return { expiresAt, pairingUri: pairingUri.toString() };
  }

  /** The signed-in owner's session, or null when signed out or holding only a companion's upload session. */
  async function ownerSession(headers: Headers) {
    const session = await auth.api.getSession({ headers });
    return session?.session.kind === "owner" ? session : null;
  }

  /** Better Auth's listSessions endpoint requires a fresh session, so authenticated pages read through this user-scoped query. */
  function activeSessions(userId: string): readonly ActiveSession[] {
    return activeSessionStatement.all(userId, new Date().toISOString());
  }

  /** Signs out one of the owner's sessions, such as a paired phone, without exposing its token. */
  async function revokeSession(userId: string, sessionId: string): Promise<boolean> {
    const row = sessionByIdStatement.get(sessionId, userId);
    if (row === null) return false;
    await (await auth.$context).internalAdapter.deleteSession(row.token);
    return true;
  }

  function connectedClients(userId: string): readonly ConnectedClient[] {
    const lastUsed = new Map(lastRefreshStatement.all(userId).map((row) => [row.clientId, row.lastUsedAt]));
    return consentsStatement.all(userId).map((row) => ({
      id: row.id,
      clientId: row.clientId,
      name: row.name?.trim() || "An unnamed client",
      uri: row.uri?.startsWith("https:") ? row.uri : undefined,
      scopes: scopeList(row.scopes),
      connectedAt: row.createdAt,
      lastUsedAt: lastUsed.get(row.clientId) ?? undefined,
    }));
  }

  /** Access tokens are self-contained JWTs, so a disconnect only takes effect because /api/mcp checks this. */
  function isClientConnected(userId: string, clientId: string): boolean {
    return consentExistsStatement.get(userId, clientId) !== null;
  }

  /** Removes MCP client registrations nobody approved within a day, so open registration cannot pile up. */
  function purgeUnapprovedClients(now = Date.now()): number {
    return purgeAbandonedClients(new Date(now - unapprovedClientSeconds * 1000).toISOString());
  }
  purgeUnapprovedClients();
  const purgeTimer = setInterval(() => purgeUnapprovedClients(), 60 * 60 * 1000);
  purgeTimer.unref();

  /** Revokes the consent and every token the client holds for this owner. */
  function disconnectClientByConsent(userId: string, consentId: string): boolean {
    const consent = consentClientStatement.get(consentId, userId);
    if (consent === null) return false;
    disconnectClient(userId, consent.clientId);
    return true;
  }

  return {
    auth,
    /** A key for one purpose, derived from the persistent auth secret so it survives restarts. */
    derivedKey: (purpose: string): Buffer => createHmac("sha256", secret).update(`fairth/${purpose}`).digest(),
    approveDeviceCode,
    connectedClients,
    disconnectClient: disconnectClientByConsent,
    isClientConnected,
    ownerSession,
    purgeUnapprovedClients,
    revokeSession,
    activeCompanionSessionTokens: (userId: string): readonly string[] => activeSessions(userId)
      .filter((session) => session.userAgent?.startsWith("Fairth Companion/") === true)
      .map((session) => session.token),
    activeSessions,
    companionClientId,
    createCompanionPairing,
    createOwner,
    ownerSetupUrl,
    close: () => {
      clearInterval(purgeTimer);
      database.close();
    },
  };
}

export type AuthService = Awaited<ReturnType<typeof createAuthService>>;
