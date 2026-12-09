import { mcpDisabledResponse, publicDiscovery } from "@/mcp/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// RFC 9728 metadata for /api/mcp. The MCP plugin answers it, but only for requests routed to Better Auth.
export async function GET(request: Request): Promise<Response> {
  const { authService, config } = await (await import("@/runtime")).getRuntime();
  if (config.mcpResource === undefined) return mcpDisabledResponse();
  return publicDiscovery(await authService.auth.handler(request));
}
