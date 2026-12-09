import { isAPIError } from "better-auth/api";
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
  try {
    const result = await authService.auth.api.signInEmail({
      body: {
        email: formString(body, "email"),
        password: formString(body, "password"),
        ...(oauthQuery === "" ? {} : { oauth_query: oauthQuery }),
      },
      headers: request.headers,
      returnHeaders: true,
    });
    return redirectWithHeaders(oauthRedirectUrl(result.response) ?? next, result.headers);
  } catch (error) {
    if (oauthQuery !== "" && isAPIError(error) && error.body?.error === "invalid_signature") {
      return redirectWithError("/login", "The AI client's authorization request expired. Start connecting it again.");
    }
    return redirectWithError(retry, "The email or password was not accepted.");
  }
}
