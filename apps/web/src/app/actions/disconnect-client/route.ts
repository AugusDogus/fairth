import { formString, redirectWithError, redirectWithHeaders, sameOrigin } from "@/owner-http";

export async function POST(request: Request): Promise<Response> {
  const { getRuntime } = await import("@/runtime");
  const { authService, config } = await getRuntime();
  if (!sameOrigin(request, config)) {
    return Response.json({ error: "invalid_origin", message: "Reload the AI clients page and submit it from the configured Fairth origin." }, { status: 403 });
  }
  const session = await authService.auth.api.getSession({ headers: request.headers });
  if (session === null) return redirectWithHeaders(`/login?next=${encodeURIComponent("/ai-clients")}`);
  const body = await request.formData();
  if (!authService.disconnectClient(session.user.id, formString(body, "consentId"))) {
    return redirectWithError("/ai-clients", "That client was already disconnected.");
  }
  return redirectWithHeaders("/ai-clients");
}
