import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthService } from "../auth";
import { challengeScopes, fairthScopes, McpScope } from "./scopes";
import { createFairthMcpServer, maxInlineBytes, type FairthMcpContext } from "./server";

export type McpEndpointDependencies = Readonly<{
  /** The MCP resource URL that access tokens are bound to. */
  resource: string;
  authService: Pick<AuthService, "auth" | "isClientConnected">;
  /** Everything but the token-derived identity, which the endpoint fills in per request. */
  context: Omit<FairthMcpContext, "userId" | "clientId" | "scopes">;
}>;

/** Fits the largest inline upload as base64, with room for a slightly larger one to reach the tool's own error. */
const maxRequestBodySize = Math.ceil(maxInlineBytes / 3) * 4 + 1024 * 1024;

// Signature, issuer, audience and expiry are already verified; these are the claims tools rely on.
const AccessTokenClaims = z.object({
  sub: z.string().min(1),
  azp: z.string().min(1),
  scope: z.string().default(""),
  exp: z.number().optional(),
});

export function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`;
}

/** The same challenge as a missing token, so the client starts authorization again. */
function disconnected(resourceMetadataUrl: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "This client was disconnected from Fairth. Authorize it again." }, id: null },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="The client was disconnected", resource_metadata="${resourceMetadataUrl}", scope="${challengeScopes.join(" ")}"`,
      },
    },
  );
}

/**
 * The remote MCP endpoint. Every request carries an access token from Fairth's OAuth server; each is
 * served by a fresh, stateless MCP server bound to that token's owner, client and scopes.
 */
export function createMcpEndpoint(dependencies: McpEndpointDependencies): (request: Request) => Promise<Response> {
  const { resource, authService, context } = dependencies;
  const resourceMetadataUrl = protectedResourceMetadataUrl(resource);
  return requireMcpAuth(
    authService.auth,
    async (request, payload) => {
      const claims = AccessTokenClaims.parse(payload);
      // A disconnected client's access token stays cryptographically valid until it expires.
      if (!authService.isClientConnected(claims.sub, claims.azp)) return disconnected(resourceMetadataUrl);
      const scopes = claims.scope.split(" ").filter(Boolean);
      const handler = createMcpHandler(
        () => createFairthMcpServer({ ...context, userId: claims.sub, clientId: claims.azp, scopes }),
        {
          // Serves the current protocol and, statelessly, the 2025 revisions most clients still use.
          legacy: "stateless",
          maxRequestBodySize,
          // Names only: SDK messages can echo request content.
          onerror: (error) => console.error(JSON.stringify({ level: "error", event: "mcp_request_failed", error: error.name })),
        },
      );
      return handler.fetch(request, {
        authInfo: {
          token: request.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "",
          clientId: claims.azp,
          scopes,
          ...(claims.exp === undefined ? {} : { expiresAt: claims.exp }),
          resource: new URL(resource),
          resourceMetadataUrl,
        },
      });
    },
    {
      resource,
      // Any one Fairth scope is enough to connect; each tool checks the one it needs.
      requiredScopes: [McpScope.read],
      isScopeSatisfied: (_required, granted) => fairthScopes.some((scope) => granted.has(scope)),
      challengeScopes,
    },
  );
}
