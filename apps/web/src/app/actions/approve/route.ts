import { formString, redirectWithError, redirectWithHeaders, sameOrigin } from "@/owner-http";

export async function POST(request: Request): Promise<Response> {
  const { getRuntime } = await import("@/runtime");
  const { authService, config } = await getRuntime();
  if (!sameOrigin(request, config)) {
    return Response.json({ error: "invalid_origin", message: "Reload the approval page and submit it from the configured Fairth origin." }, { status: 403 });
  }

  const body = await request.formData();
  const userCode = formString(body, "userCode");
  const returnPath = `/device?user_code=${encodeURIComponent(userCode)}`;
  if (await authService.ownerSession(request.headers) === null) return redirectWithHeaders(`/login?next=${encodeURIComponent(returnPath)}`);
  try {
    await authService.auth.api.deviceApprove({ body: { userCode }, headers: request.headers });
    return redirectWithHeaders("/device-approved");
  } catch {
    return redirectWithError(returnPath, "This device could not be approved. Reload the request and verify that the code is still active.");
  }
}
