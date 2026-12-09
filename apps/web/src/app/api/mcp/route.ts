import { getMcpEndpoint, mcpDisabledResponse } from "@/mcp/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handle(request: Request): Promise<Response> {
  const endpoint = await getMcpEndpoint();
  return endpoint === undefined ? mcpDisabledResponse() : endpoint(request);
}

export { handle as DELETE, handle as GET, handle as POST };
