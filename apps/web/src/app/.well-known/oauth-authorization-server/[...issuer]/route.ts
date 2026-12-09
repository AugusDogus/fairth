import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { mcpDisabledResponse, publicDiscovery } from "@/mcp/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// RFC 8414 inserts the issuer path (/api/auth) after the well-known prefix, outside Better Auth's routes.
export async function GET(request: Request): Promise<Response> {
  const { authService, config } = await (await import("@/runtime")).getRuntime();
  if (config.mcpResource === undefined) return mcpDisabledResponse();
  return publicDiscovery(await oauthProviderAuthServerMetadata(authService.auth)(request));
}
