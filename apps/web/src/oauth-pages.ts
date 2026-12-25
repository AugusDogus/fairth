import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { AuthService } from "./auth";
import { describeScope } from "./mcp/scopes";

export type PageSearchParams = Readonly<Record<string, string | readonly string[] | undefined>>;

/** Parameters Fairth's own pages add to a sign-in or consent URL, which are never part of the signed request. */
const pageParameters = new Set(["error", "next"]);

/**
 * Rebuilds the signed authorization request that Better Auth's OAuth provider appended to the sign-in
 * or consent page URL, or undefined when the page was opened normally.
 */
export function signedOAuthQuery(params: PageSearchParams): string | undefined {
  if (typeof params.sig !== "string") return undefined;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || pageParameters.has(key)) continue;
    for (const item of typeof value === "string" ? [value] : value) query.append(key, item);
  }
  return query.toString();
}

/**
 * Where a client's redirect goes, for the owner to check. Only web addresses are identified by their
 * host alone: `evil://claude.ai/cb` opens whichever app claimed `evil`, so other schemes are shown too.
 */
export function returnAddress(redirectUri: string): string {
  const { host, pathname, protocol } = new URL(redirectUri);
  if (protocol === "https:" || protocol === "http:") return host;
  return host === "" ? `${protocol}${pathname}` : `${protocol}//${host}`;
}

export type ConsentRequest =
  | Readonly<{
    ok: true;
    oauthQuery: string;
    client: Readonly<{ name: string; uri: string | undefined; returnAddress: string }>;
    scopes: readonly Readonly<{ scope: string; description: string }>[];
  }>
  | Readonly<{ ok: false; message: string }>;

/** Verifies a consent page's signed request and describes the client and access it asks for. */
export async function consentRequest(authService: Pick<AuthService, "auth">, oauthQuery: string, headers: Headers): Promise<ConsentRequest> {
  const { secret } = await authService.auth.$context;
  if (!await verifyOAuthQueryParams(oauthQuery, secret)) {
    return { ok: false, message: "This authorization link is invalid or expired. Start connecting the AI client again." };
  }
  const query = new URLSearchParams(oauthQuery);
  const clientId = query.get("client_id");
  const redirectUri = query.get("redirect_uri");
  if (clientId === null || redirectUri === null) {
    return { ok: false, message: "This authorization request is missing the client or its return address. Start connecting the AI client again." };
  }
  let client;
  try {
    client = await authService.auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers });
  } catch {
    return { ok: false, message: "This AI client is not registered with Fairth or was removed. Start connecting it again." };
  }
  return {
    ok: true,
    oauthQuery,
    client: {
      name: client.client_name?.trim() || "An unnamed client",
      uri: client.client_uri?.startsWith("https:") ? client.client_uri : undefined,
      // Registrant-chosen names can impersonate anyone, so the return address is always shown too.
      returnAddress: returnAddress(redirectUri),
    },
    scopes: (query.get("scope") ?? "").split(" ").filter(Boolean).map((scope) => ({ scope, description: describeScope(scope) })),
  };
}

/** The OAuth provider answers sign-in and consent with where the browser goes next. */
export function oauthRedirectUrl(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("url" in value)) return undefined;
  return typeof value.url === "string" ? value.url : undefined;
}
