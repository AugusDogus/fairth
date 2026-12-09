import { getRuntime } from "@/runtime";
import { mcpDisabledResponse } from "@/mcp/runtime";
import { StorageError } from "@/storage";
import { uploadBody } from "@/upload-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = Readonly<{ params: Promise<{ token: string }> }>;

/** Receives the bytes for an upload link created by the MCP create_upload_link tool. */
export async function PUT(request: Request, { params }: RouteContext): Promise<Response> {
  const { authService, config, storage, uploadLinks } = await getRuntime();
  if (config.mcpResource === undefined) return mcpDisabledResponse();
  const redeemed = uploadLinks.redeem((await params).token);
  if (!redeemed.ok) return Response.json({ error: "invalid_link", message: redeemed.message }, { status: 403 });
  const { claims } = redeemed;
  if (!authService.isClientConnected(claims.sub, claims.cid)) {
    return Response.json({ error: "invalid_link", message: "The AI client that created this link was disconnected from Fairth." }, { status: 403 });
  }
  const declared = request.headers.get("content-length");
  if (claims.size !== undefined && declared !== null && Number(declared) !== claims.size) {
    uploadLinks.release(claims.nonce);
    return Response.json({ error: "size_mismatch", message: `This link expects ${claims.size} bytes; the request declares ${declared}.` }, { status: 400 });
  }
  try {
    const stored = await storage.acceptStream(
      claims.filename,
      { deviceId: `mcp:${claims.cid}`, ...(claims.capturedAt === undefined ? {} : { capturedAt: claims.capturedAt }) },
      uploadBody(request),
      { ...(claims.size === undefined ? {} : { exactBytes: claims.size }), ...(claims.sha256 === undefined ? {} : { expectedSha256: claims.sha256 }) },
    );
    return Response.json({ status: "queued", ...stored }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    // A failed transfer may be retried with the same link.
    uploadLinks.release(claims.nonce);
    if (error instanceof StorageError) return Response.json({ error: error.code, message: error.message }, { status: error.code === "not_found" ? 404 : 400 });
    throw error;
  }
}
