import { oauthRedirectUrl } from "@/oauth-pages";
import { formString, redirectWithError, redirectWithHeaders, safeNext, sameOrigin } from "@/owner-http";

export async function POST(request: Request): Promise<Response> {
  const { getRuntime } = await import("@/runtime");
  const { authService, config } = await getRuntime();
  if (!sameOrigin(request, config)) {
    return Response.json({ error: "invalid_origin", message: "Reload the owner sign-in page and submit it from the configured Fairth origin." }, { status: 403 });
  }

  const body = await request.formData();
  const next = safeNext(formString(body, "next"));
  // An AI client's signed authorization request, which sign-in continues to the consent page.
  const oauthQuery = formString(body, "oauth_query");
  const retry = oauthQuery === "" ? `/login?next=${encodeURIComponent(next)}` : `/login?${oauthQuery}`;
  // Better Auth applies its sign-in rate limit, per forwarded address, only to requests through its handler.
  const headers = new Headers({ "content-type": "application/json", origin: new URL(config.publicBaseUrl).origin });
  for (const name of ["user-agent", "x-forwarded-for"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const response = await authService.auth.handler(new Request(new URL("/api/auth/sign-in/email", config.publicBaseUrl), {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: formString(body, "email"),
      password: formString(body, "password"),
      ...(oauthQuery === "" ? {} : { oauth_query: oauthQuery }),
    }),
  }));
  const result: unknown = await response.json().catch(() => undefined);
  if (response.ok) {
    const cookies = new Headers();
    for (const cookie of response.headers.getSetCookie()) cookies.append("set-cookie", cookie);
    return redirectWithHeaders(oauthRedirectUrl(result) ?? next, cookies);
  }
  if (response.status === 429) return redirectWithError(retry, "Too many sign-in attempts. Wait a minute and try again.");
  if (oauthQuery !== "" && typeof result === "object" && result !== null && "error" in result && result.error === "invalid_signature") {
    return redirectWithError("/login", "The AI client's authorization request expired. Start connecting it again.");
  }
  return redirectWithError(retry, "The email or password was not accepted.");
}
