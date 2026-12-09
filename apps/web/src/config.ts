import { resolve } from "node:path";

export type Config = Readonly<{
  host: string;
  port: number;
  incomingRoot: string;
  authDataRoot: string;
  publicBaseUrl: string;
  androidWorkerUrl: string;
  androidViewerUrl: string;
  maxUploadBytes: number;
  chunkBytes: number;
  /** The MCP endpoint, which access tokens are bound to, or undefined when MCP is off. */
  mcpResource: string | undefined;
}>;

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer; received ${raw}.`);
  }
  return value;
}

function httpUrl(name: string, fallback: string): string {
  const raw = process.env[name] ?? fallback;
  const parsed = new URL(raw);
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${name} must be an HTTP(S) URL without embedded credentials; received ${raw}.`);
  }
  return parsed.toString().replace(/\/$/, "");
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * MCP clients authorize over OAuth, which needs HTTPS outside loopback. MCP is on by default when the
 * public origin allows it, off with FAIRTH_MCP_ENABLED=false, and a startup error when explicitly
 * enabled on an origin that cannot serve it.
 */
export function mcpResourceFor(publicOrigin: string, setting: string | undefined): string | undefined {
  const value = setting?.trim() ?? "";
  if (value !== "" && value !== "true" && value !== "false") {
    throw new Error(`FAIRTH_MCP_ENABLED must be true or false; received ${setting}.`);
  }
  if (value === "false") return undefined;
  const origin = new URL(publicOrigin);
  if (origin.protocol === "https:" || isLoopbackHost(origin.hostname)) return `${origin.origin}/api/mcp`;
  if (value === "true") {
    throw new Error(`FAIRTH_MCP_ENABLED=true requires an HTTPS PUBLIC_BASE_URL, such as a Tailscale Serve address; received ${publicOrigin}.`);
  }
  return undefined;
}

export function loadConfig(): Config {
  const port = positiveInteger("PORT", 3000);
  const publicBaseUrl = process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`;
  const parsedPublicUrl = new URL(publicBaseUrl);
  if ((parsedPublicUrl.protocol !== "http:" && parsedPublicUrl.protocol !== "https:") || parsedPublicUrl.pathname !== "/") {
    throw new Error(`PUBLIC_BASE_URL must be an HTTP(S) origin without a path; received ${publicBaseUrl}.`);
  }

  return {
    host: process.env.HOST ?? "0.0.0.0",
    port,
    incomingRoot: resolve(/* turbopackIgnore: true */ process.env.INCOMING_ROOT ?? "/incoming"),
    authDataRoot: resolve(/* turbopackIgnore: true */ process.env.AUTH_DATA_ROOT ?? "/data"),
    publicBaseUrl: parsedPublicUrl.origin,
    androidWorkerUrl: httpUrl("ANDROID_WORKER_URL", "http://127.0.0.1:3001"),
    androidViewerUrl: httpUrl("ANDROID_VIEWER_URL", "http://localhost:6080/vnc.html?autoconnect=1&resize=scale"),
    maxUploadBytes: positiveInteger("MAX_UPLOAD_BYTES", 50 * 1024 * 1024 * 1024),
    chunkBytes: positiveInteger("UPLOAD_CHUNK_BYTES", 8 * 1024 * 1024),
    mcpResource: mcpResourceFor(parsedPublicUrl.origin, process.env.FAIRTH_MCP_ENABLED),
  };
}
