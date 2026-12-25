import { oauthRedirectUrl } from "@/oauth-pages";
import { formString, redirectWithError, redirectWithHeaders, sameOrigin } from "@/owner-http";

export async function POST(request: Request): Promise<Response> {
  const { getRuntime } = await import("@/runtime");
  const { authService, config } = await getRuntime();
  if (!sameOrigin(request, config)) {
    return Response.json({ error: "invalid_origin", message: "Reload the consent page and submit it from the configured Fairth origin." }, { status: 403 });
  }
  const body = await request.formData();
  const oauthQuery = formString(body, "oauth_query");
  if (await authService.ownerSession(request.headers) === null) return redirectWithHeaders(`/login?${oauthQuery}`);
  const accept = formString(body, "accept") === "true";
  // The OAuth provider checks the owner's session and the signed request, then answers with the
  // client's redirect: an authorization code, or access_denied.
  const response = await authService.auth.handler(new Request(new URL("/api/auth/oauth2/consent", config.publicBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: request.headers.get("cookie") ?? "",
      origin: new URL(config.publicBaseUrl).origin,
    },
    body: JSON.stringify({ accept, oauth_query: oauthQuery }),
  }));
  const location = response.ok ? oauthRedirectUrl(await response.json().catch(() => undefined)) : undefined;
  if (location === undefined) {
    return redirectWithError(`/consent?${oauthQuery}`, "Fairth could not record your decision. The request may have expired; start connecting the client again.");
  }
  return redirectWithHeaders(location);
}
