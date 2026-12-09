import { oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { mcpDisabledResponse, publicDiscovery } from "@/mcp/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Some MCP clients look for OpenID Connect discovery instead of RFC 8414 metadata.
export async function GET(request: Request): Promise<Response> {
  const { authService, config } = await (await import("@/runtime")).getRuntime();
  if (config.mcpResource === undefined) return mcpDisabledResponse();
  return publicDiscovery(await oauthProviderOpenIdConfigMetadata(authService.auth)(request));
}
