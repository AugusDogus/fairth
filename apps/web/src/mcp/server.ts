import { Readable } from "node:stream";
import { McpServer, requireScopes, type CallToolResult } from "@modelcontextprotocol/server";
import { TRPCClientError } from "@trpc/client";
import { z } from "zod";
import {
  AndroidOnboardingSchema,
  AndroidPipelineProgressSchema,
  ImportListPageSchema,
  ImportStatusSchema,
  type AndroidOnboarding,
  type AndroidOperationResult,
  type AndroidPipelineProgress,
  type ImportListInput,
  type ImportListPage,
} from "@fairth/android-rpc";
import type { AuthService } from "../auth";
import type { Config } from "../config";
import type { CompanionPresence } from "../presence";
import type { UploadStorage } from "../storage";
import { StorageError } from "../storage";
import { decodeInlineMedia, mediaFilename, urlFilename } from "./media";
import { fetchPublicFile, RemoteFetchError, type RemoteFile } from "./remote-fetch";
import { describeScope, McpScope } from "./scopes";
import { uploadLinkSeconds, type UploadLinks } from "./upload-link";

/** The Android worker's procedures, as the web app reaches them over its private RPC. */
export type AndroidApi = Readonly<{
  status: () => Promise<AndroidOnboarding>;
  progress: () => Promise<AndroidPipelineProgress>;
  openGoogleAccount: () => Promise<AndroidOperationResult>;
  configurePhotos: () => Promise<AndroidOperationResult>;
  reconcileProvisioning: () => Promise<AndroidOperationResult>;
  listImports: (input: ImportListInput) => Promise<ImportListPage>;
  retryFailedImports: (sha256?: string) => Promise<{ retrying: number }>;
}>;

/** Everything a tool may touch, bound to one verified access token. */
export type FairthMcpContext = Readonly<{
  userId: string;
  clientId: string;
  scopes: readonly string[];
  config: Pick<Config, "publicBaseUrl" | "androidViewerUrl" | "maxUploadBytes">;
  authService: Pick<AuthService, "activeSessions" | "approveDeviceCode" | "createCompanionPairing" | "revokeSession">;
  android: AndroidApi;
  storage: Pick<UploadStorage, "acceptStream">;
  presence: Pick<CompanionPresence, "lastSeen">;
  uploadLinks: Pick<UploadLinks, "create">;
  fetchFile?: (url: string) => Promise<RemoteFile>;
}>;

/** Inline uploads travel inside one JSON-RPC message, so keep them small; larger files use a link. */
export const maxInlineBytes = 8 * 1024 * 1024;
const companionUserAgentPrefix = "Fairth Companion/";
const sha256Schema = z.string().regex(/^[a-fA-F0-9]{64}$/, "Must be a 64-character hexadecimal SHA-256 digest.");

const instructions = [
  "Fairth is a self-hosted bridge that puts photos and videos into the owner's Google Photos library through a private Android appliance running the official Google Photos app.",
  "Call get_status first. If a setup step is action_required, run the tool it names (configure_photos), or for open_google_account send the owner to the viewer link, since only a person may enter Google credentials.",
  "Files reach Google Photos in two stages: Fairth imports each file into Android (see get_progress and list_imports), then Google Photos uploads it to the cloud on its own schedule.",
  "upload_media sends a photo or video by public URL or small inline base64. For local or large files, call create_upload_link and upload the bytes to the returned URL with an HTTP PUT. Then follow the returned sha256 with list_imports.",
  "Phones running the Fairth companion app are listed by list_devices. To add one, create_pairing_link returns a link to open on the phone, or approve_device approves a code the app shows.",
  "Timestamps are ISO 8601 UTC.",
].join("\n");

function ok<T extends Record<string, unknown>>(text: string, structuredContent: T): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function missingScope(ctx: FairthMcpContext, scope: McpScope): CallToolResult | undefined {
  if (ctx.scopes.includes(scope)) return undefined;
  const granted = ctx.scopes.filter((value) => value.startsWith("fairth:"));
  return fail(
    `This tool needs the "${scope}" scope (to ${describeScope(scope).toLowerCase()}), but this client was approved with ${
      granted.length > 0 ? `only ${granted.join(", ")}` : "no Fairth scopes"
    }. Nothing was done. Disconnect and reconnect the client, then approve "${scope}" in the Fairth browser window.`,
  );
}

/** Runs a tool body that reaches the Android worker, turning an unreachable worker into a useful error. */
async function withWorker(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error) {
    // Only an answer from the worker carries error data. It can include a stack, so pass on just the message.
    if (error instanceof TRPCClientError && error.data) return fail(`Fairth's Android worker reported an error: ${error.message}`);
    const detail = error instanceof Error ? error.message : "unknown error";
    return fail(`Fairth's Android worker did not answer (${detail}). It may still be starting; retry in a minute, or check bin/fairth-android status on the host.`);
  }
}

function operationText(result: AndroidOperationResult, success: string): CallToolResult {
  return result.ok ? ok(success, { ok: true }) : { ...ok(result.message, { ok: false, message: result.message }), isError: true };
}

function onboardingText(status: AndroidOnboarding): string {
  const lines = status.steps.map((step) => {
    const action = step.state === "action_required" ? ` Next: ${step.action === "configure_photos" ? "call configure_photos" : "call open_google_account and have the owner sign in"}.` : "";
    return `- ${step.label}: ${step.state.replace("_", " ")}. ${step.detail}${action}`;
  });
  const summary = status.automaticReady && status.googleAccountReady
    ? "Fairth is set up and importing to Google Photos."
    : "Fairth still needs setup before it can back up photos.";
  return [summary, ...lines].join("\n");
}

function progressText(progress: AndroidPipelineProgress): string {
  const { imports, googlePhotos } = progress;
  return [
    `Imports into Android: ${imports.pending} pending, ${imports.imported} imported, ${imports.duplicate} duplicates skipped, ${imports.failed} failed.`,
    `Google Photos: ${googlePhotos.state.replace("_", " ")}. ${googlePhotos.detail}`,
    ...(imports.failed > 0 ? ["Call list_imports with status \"failed\" to see why, and retry_failed_imports after fixing the cause."] : []),
  ].join("\n");
}

const OperationOutput = z.object({ ok: z.boolean(), message: z.string().optional() });
const DeviceSchema = z.object({
  device_id: z.string(),
  name: z.string(),
  paired_at: z.string(),
  expires_at: z.string(),
  last_seen_at: z.string().nullable(),
});

export function createFairthMcpServer(ctx: FairthMcpContext): McpServer {
  const server = new McpServer({ name: "fairth", title: "Fairth", version: "1.0.0", websiteUrl: ctx.config.publicBaseUrl }, { instructions });
  const read = { scopeChallenge: requireScopes(McpScope.read) } as const;
  const manage = { scopeChallenge: requireScopes(McpScope.manage) } as const;
  const upload = { scopeChallenge: requireScopes(McpScope.upload) } as const;

  server.registerTool("get_status", {
    title: "Get appliance status",
    description: "Reports whether the Fairth appliance is ready: Android boot, Google apps, Magisk, LSPosed, PixelMask, the Google account, and Google Photos backup. Steps that are action_required name the tool that fixes them.",
    inputSchema: z.object({}),
    outputSchema: AndroidOnboardingSchema.extend({ viewer_url: z.string() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    ...read,
  }, async () => missingScope(ctx, McpScope.read) ?? withWorker(async () => {
    const status = await ctx.android.status();
    return ok(onboardingText(status), { ...status, viewer_url: ctx.config.androidViewerUrl });
  }));

  server.registerTool("get_progress", {
    title: "Get backup progress",
    description: "Counts files waiting for, finished, or failed in the import into Android, and reports what Google Photos is doing with its cloud upload.",
    inputSchema: z.object({}),
    outputSchema: AndroidPipelineProgressSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    ...read,
  }, async () => missingScope(ctx, McpScope.read) ?? withWorker(async () => {
    const progress = await ctx.android.progress();
    return ok(progressText(progress), progress);
  }));

  server.registerTool("list_imports", {
    title: "List imports",
    description: "Lists files Fairth has imported into Android, newest first, with each file's SHA-256, status (pending, imported, duplicate, failed), attempts and last error. Filter by status or by one file's sha256; page with cursor = the previous result's nextCursor.",
    inputSchema: z.object({
      status: ImportStatusSchema.optional().describe("Only imports with this status."),
      sha256: sha256Schema.optional().describe("Only the import of the file with this SHA-256, such as one upload_media returned."),
      limit: z.number().int().min(1).max(200).optional().describe("How many to return (1-200, default 50)."),
      cursor: z.string().max(512).optional().describe("nextCursor from the previous page."),
    }),
    outputSchema: ImportListPageSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    ...read,
  }, async ({ status, sha256, limit, cursor }) => missingScope(ctx, McpScope.read) ?? withWorker(async () => {
    const page = await ctx.android.listImports({
      limit: limit ?? 50,
      ...(status === undefined ? {} : { status }),
      ...(sha256 === undefined ? {} : { sha256: sha256.toLowerCase() }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    const lines = page.imports.map((entry) =>
      `- ${entry.filename} (${entry.sha256.slice(0, 12)}…): ${entry.status}${entry.error === undefined ? "" : `, ${entry.error}`}`);
    const text = page.imports.length === 0
      ? (sha256 === undefined ? "No imports match." : "Fairth has not started importing that file yet. A new upload waits about 15 seconds until it is stable; check again shortly.")
      : [...lines, ...(page.nextCursor === undefined ? [] : ["More results: pass nextCursor as cursor."])].join("\n");
    return ok(text, page);
  }));

  server.registerTool("list_devices", {
    title: "List paired phones",
    description: "Lists phones signed in with the Fairth companion app, with when each paired and last reached Fairth.",
    inputSchema: z.object({}),
    outputSchema: z.object({ devices: z.array(DeviceSchema) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    ...read,
  }, async () => {
    const denied = missingScope(ctx, McpScope.read);
    if (denied !== undefined) return denied;
    const sessions = ctx.authService.activeSessions(ctx.userId).filter((session) => session.userAgent?.startsWith(companionUserAgentPrefix) === true);
    const devices = await Promise.all(sessions.map(async (session) => ({
      device_id: session.id,
      name: session.userAgent ?? "Fairth companion",
      paired_at: new Date(session.createdAt).toISOString(),
      expires_at: new Date(session.expiresAt).toISOString(),
      last_seen_at: (await ctx.presence.lastSeen(session.token))?.toISOString() ?? null,
    })));
    const text = devices.length === 0
      ? "No phones are paired. Use create_pairing_link to pair one."
      : devices.map((device) => `- ${device.name} (device_id ${device.device_id}): paired ${device.paired_at}, last seen ${device.last_seen_at ?? "never"}`).join("\n");
    return ok(text, { devices });
  });

  server.registerTool("configure_photos", {
    title: "Configure Google Photos",
    description: "Turns on Google Photos backup for Fairth's import folder on the Android appliance. Run it when get_status reports the photos step as action_required.",
    inputSchema: z.object({}),
    outputSchema: OperationOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...manage,
  }, async () => missingScope(ctx, McpScope.manage) ?? withWorker(async () =>
    operationText(await ctx.android.configurePhotos(), "Google Photos backup is configured. Call get_status to confirm.")));

  server.registerTool("open_google_account", {
    title: "Open Google sign-in",
    description: "Opens Android's Google account sign-in on the appliance and returns the viewer link. The owner must enter their Google credentials there themselves; Fairth never handles them.",
    inputSchema: z.object({}),
    outputSchema: OperationOutput.extend({ viewer_url: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...manage,
  }, async () => missingScope(ctx, McpScope.manage) ?? withWorker(async () => {
    const result = await ctx.android.openGoogleAccount();
    if (!result.ok) return { ...ok(result.message, { ok: false, message: result.message, viewer_url: ctx.config.androidViewerUrl }), isError: true };
    return ok(
      `Google sign-in is open on the appliance. Ask the owner to open ${ctx.config.androidViewerUrl} and sign in to Google there, then call get_status.`,
      { ok: true, viewer_url: ctx.config.androidViewerUrl },
    );
  }));

  server.registerTool("reconcile_provisioning", {
    title: "Retry Android provisioning",
    description: "Re-runs automatic Android provisioning: installs changed APKs and modules, enables Zygisk and PixelMask, and reboots Android if needed. Use it after the owner fixes a missing artifact. Takes up to a few minutes.",
    inputSchema: z.object({}),
    outputSchema: OperationOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...manage,
  }, async () => missingScope(ctx, McpScope.manage) ?? withWorker(async () =>
    operationText(await ctx.android.reconcileProvisioning(), "Android provisioning finished. Call get_status to confirm every step is complete.")));

  server.registerTool("retry_failed_imports", {
    title: "Retry failed imports",
    description: "Makes Fairth retry failed imports on its next scan (within seconds), including files that reached the retry limit. Retries every failed import, or only the one with sha256.",
    inputSchema: z.object({ sha256: sha256Schema.optional().describe("Retry only this file's import.") }),
    outputSchema: z.object({ retrying: z.number().int() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...manage,
  }, async ({ sha256 }) => missingScope(ctx, McpScope.manage) ?? withWorker(async () => {
    const result = await ctx.android.retryFailedImports(sha256?.toLowerCase());
    const text = result.retrying === 0
      ? "No failed imports matched. Nothing to retry."
      : `Retrying ${result.retrying} failed ${result.retrying === 1 ? "import" : "imports"}. Check list_imports in a minute.`;
    return ok(text, result);
  }));

  server.registerTool("create_pairing_link", {
    title: "Create a phone pairing link",
    description: "Creates a one-time link that pairs a phone with the Fairth companion app. Opening it on the phone, or scanning it as a QR code, signs the app in. It expires in 30 minutes.",
    inputSchema: z.object({}),
    outputSchema: z.object({ pairing_uri: z.string(), expires_at: z.string(), onboarding_url: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ...manage,
  }, async () => {
    const denied = missingScope(ctx, McpScope.manage);
    if (denied !== undefined) return denied;
    try {
      const pairing = await ctx.authService.createCompanionPairing(ctx.userId);
      const onboardingUrl = new URL("/onboarding", ctx.config.publicBaseUrl).toString();
      const expiresAt = new Date(pairing.expiresAt).toISOString();
      return ok(
        `Open this link on the phone with the Fairth app installed, before ${expiresAt}: ${pairing.pairingUri}\nAnyone with the link can pair a phone, so share it only with the owner. The owner can also scan a QR code at ${onboardingUrl}.`,
        { pairing_uri: pairing.pairingUri, expires_at: expiresAt, onboarding_url: onboardingUrl },
      );
    } catch (error) {
      return fail(`Fairth could not create a pairing link: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  });

  server.registerTool("approve_device", {
    title: "Approve a phone",
    description: "Approves a phone that is waiting to sign in to the Fairth companion app, using the code the app shows (such as ABCD-EFGH). Confirm with the owner that the code is from their phone first.",
    inputSchema: z.object({ code: z.string().min(4).max(32).describe("The code shown in the Fairth app.") }),
    outputSchema: OperationOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...manage,
  }, async ({ code }) => {
    const denied = missingScope(ctx, McpScope.manage);
    if (denied !== undefined) return denied;
    const result = ctx.authService.approveDeviceCode(ctx.userId, code);
    return result.ok
      ? ok("The phone is approved and will finish signing in within a few seconds.", { ok: true })
      : { ...ok(result.message, { ok: false, message: result.message }), isError: true };
  });

  server.registerTool("revoke_device", {
    title: "Disconnect a phone",
    description: "Signs a phone out of Fairth at once. It stops uploading until paired again. Get device_id from list_devices.",
    inputSchema: z.object({ device_id: z.string().min(1).max(128).describe("device_id from list_devices.") }),
    outputSchema: OperationOutput,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    ...manage,
  }, async ({ device_id }) => {
    const denied = missingScope(ctx, McpScope.manage);
    if (denied !== undefined) return denied;
    const device = ctx.authService.activeSessions(ctx.userId).find((session) => session.id === device_id);
    if (device === undefined || device.userAgent?.startsWith(companionUserAgentPrefix) !== true) {
      return fail("No paired phone has that device_id. Call list_devices for current ids.");
    }
    await ctx.authService.revokeSession(ctx.userId, device_id);
    return ok(`${device.userAgent} is signed out of Fairth.`, { ok: true });
  });

  const uploadOutput = z.object({ filename: z.string(), sha256: z.string(), size: z.number().int(), status: z.literal("queued") });

  server.registerTool("upload_media", {
    title: "Upload a photo or video",
    description: `Sends one photo or video to the owner's Google Photos library through Fairth, from a public http(s) URL or from base64 data up to ${maxInlineBytes / (1024 * 1024)} MB. For a local or larger file, use create_upload_link. Duplicates of files already imported are skipped. Returns the file's sha256 for list_imports.`,
    inputSchema: z.object({
      url: z.string().url().max(4096).optional().describe("Public http(s) URL of the image or video file itself."),
      data_base64: z.string().optional().describe(`The file's bytes, base64-encoded, up to ${maxInlineBytes / (1024 * 1024)} MB.`),
      filename: z.string().min(1).max(255).optional().describe("Name with a media extension such as .jpg or .mp4. Required with data_base64 unless the extension can be inferred."),
      captured_at: z.string().max(64).optional().describe("When the photo was taken, ISO 8601, so Google Photos files it on the right date. Defaults to the upload time."),
    }),
    outputSchema: uploadOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    ...upload,
  }, async ({ url, data_base64, filename, captured_at }) => {
    const denied = missingScope(ctx, McpScope.upload);
    if (denied !== undefined) return denied;
    if ((url === undefined) === (data_base64 === undefined)) return fail("Pass exactly one of url or data_base64.");
    if (captured_at !== undefined && !Number.isFinite(Date.parse(captured_at))) return fail("captured_at must be an ISO 8601 date-time such as 2026-07-04T18:30:00Z.");
    const metadata = { deviceId: `mcp:${ctx.clientId}`, ...(captured_at === undefined ? {} : { capturedAt: new Date(captured_at).toISOString() }) };
    try {
      let stored;
      if (data_base64 !== undefined) {
        const inline = decodeInlineMedia(data_base64);
        if (!inline.ok) return fail(inline.message);
        const { bytes, contentType } = inline;
        if (bytes.length > maxInlineBytes) return fail(`Inline uploads are limited to ${maxInlineBytes} bytes; this file is ${bytes.length}. Use create_upload_link instead.`);
        const name = mediaFilename([filename], contentType);
        if (!name.ok) return fail(name.message);
        stored = await ctx.storage.acceptStream(name.filename, metadata, Readable.from([bytes]));
      } else {
        const remote = await (ctx.fetchFile ?? fetchPublicFile)(url!);
        const name = mediaFilename([filename, remote.filename, urlFilename(remote.finalUrl)], remote.contentType);
        if (!name.ok) {
          remote.body.destroy();
          return fail(name.message);
        }
        stored = await ctx.storage.acceptStream(name.filename, metadata, remote.body);
      }
      return ok(
        `Queued ${stored.filename} (${stored.size} bytes, sha256 ${stored.sha256}). Fairth imports it into Android within about a minute; follow it with list_imports sha256=${stored.sha256}.`,
        { filename: stored.filename, sha256: stored.sha256, size: stored.size, status: "queued" as const },
      );
    } catch (error) {
      if (error instanceof RemoteFetchError || error instanceof StorageError) return fail(error.message);
      throw error;
    }
  });

  server.registerTool("create_upload_link", {
    title: "Create an upload link",
    description: "Creates a one-time URL to upload one large or local photo or video with an HTTP PUT of the raw file bytes, for example: curl --upload-file IMG_1234.mov <upload_url>. The link works for one hour. Pass size and sha256 when known so Fairth rejects a truncated or altered file.",
    inputSchema: z.object({
      filename: z.string().min(1).max(255).describe("Name with a media extension such as .jpg or .mov."),
      size: z.number().int().positive().optional().describe("Exact size in bytes."),
      sha256: sha256Schema.optional().describe("SHA-256 of the file."),
      captured_at: z.string().max(64).optional().describe("When the photo was taken, ISO 8601."),
    }),
    outputSchema: z.object({ upload_url: z.string(), method: z.literal("PUT"), expires_at: z.string(), max_bytes: z.number().int() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    ...upload,
  }, async ({ filename, size, sha256, captured_at }) => {
    const denied = missingScope(ctx, McpScope.upload);
    if (denied !== undefined) return denied;
    const name = mediaFilename([filename]);
    if (!name.ok) return fail(name.message);
    if (size !== undefined && size > ctx.config.maxUploadBytes) return fail(`Fairth accepts files up to ${ctx.config.maxUploadBytes} bytes.`);
    if (captured_at !== undefined && !Number.isFinite(Date.parse(captured_at))) return fail("captured_at must be an ISO 8601 date-time such as 2026-07-04T18:30:00Z.");
    const link = ctx.uploadLinks.create({
      sub: ctx.userId,
      cid: ctx.clientId,
      filename: name.filename,
      ...(size === undefined ? {} : { size }),
      ...(sha256 === undefined ? {} : { sha256: sha256.toLowerCase() }),
      ...(captured_at === undefined ? {} : { capturedAt: new Date(captured_at).toISOString() }),
    });
    const uploadUrl = new URL(`/v1/mcp-uploads/${link.token}`, ctx.config.publicBaseUrl).toString();
    return ok(
      `PUT the raw file bytes, to be stored as ${name.filename}, to this URL within ${uploadLinkSeconds / 60} minutes, once: curl --fail --upload-file '<path to the file>' '${uploadUrl}'\nThe response includes the file's sha256 for list_imports.`,
      { upload_url: uploadUrl, method: "PUT" as const, expires_at: link.expiresAt, max_bytes: size ?? ctx.config.maxUploadBytes },
    );
  });

  return server;
}
