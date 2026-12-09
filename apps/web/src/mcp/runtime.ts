import { createAndroidApi } from "../android-worker-client";
import { createMcpEndpoint } from "./http";

let endpoint: Promise<((request: Request) => Promise<Response>) | undefined> | undefined;

/** The MCP endpoint for this server, or undefined when MCP is turned off. */
export function getMcpEndpoint(): Promise<((request: Request) => Promise<Response>) | undefined> {
  endpoint ??= (async () => {
    const { authService, companionPresence, config, storage, uploadLinks } = await (await import("../runtime")).getRuntime();
    if (config.mcpResource === undefined) return undefined;
    return createMcpEndpoint({
      resource: config.mcpResource,
      authService,
      context: {
        config,
        authService,
        android: createAndroidApi(config),
        storage,
        presence: companionPresence,
        uploadLinks,
      },
    });
  })();
  return endpoint;
}

export function mcpDisabledResponse(): Response {
  return Response.json(
    { error: "not_found", message: "MCP is turned off on this Fairth server. It needs an HTTPS PUBLIC_BASE_URL, and FAIRTH_MCP_ENABLED must not be false." },
    { status: 404 },
  );
}

/** Discovery documents are public metadata, fetched cross-origin by browser-based MCP clients. */
export async function publicDiscovery(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  return new Response(response.body, { status: response.status, headers });
}
