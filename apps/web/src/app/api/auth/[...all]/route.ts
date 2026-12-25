export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handle(request: Request): Promise<Response> {
  if (new URL(request.url).pathname === "/api/auth/sign-up/email") {
    return Response.json(
      { error: "not_found", message: "Owner registration is only available through the one-time setup link." },
      { status: 404 },
    );
  }
  const { authService } = await (await import("@/runtime")).getRuntime();
  // Leave refreshing to the handler, whose response renews the browser's cookie too.
  const session = await authService.auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } });
  if (session?.session.kind === "companion") {
    return Response.json(
      { error: "forbidden", message: "A companion session can only upload media. Sign in as the Fairth owner to continue." },
      { status: 403 },
    );
  }
  return authService.auth.handler(request);
}

export { handle as GET, handle as POST };
