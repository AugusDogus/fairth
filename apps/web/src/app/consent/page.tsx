import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { BotIcon, CheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { OwnerError } from "@/components/owner-error";
import { OwnerShell } from "@/components/owner-shell";
import { consentRequest, signedOAuthQuery, type PageSearchParams } from "@/oauth-pages";

type ConsentPageProps = Readonly<{ searchParams: Promise<PageSearchParams> }>;

export default async function ConsentPage({ searchParams }: ConsentPageProps) {
  const params = await searchParams;
  const error = typeof params.error === "string" ? params.error : undefined;
  const oauthQuery = signedOAuthQuery(params);
  const { getRuntime } = await import("@/runtime");
  const requestHeaders = new Headers(await headers());
  const { authService } = await getRuntime();
  const session = await authService.auth.api.getSession({ headers: requestHeaders });
  if (session === null) redirect(oauthQuery === undefined ? "/login" : `/login?${oauthQuery}`);

  const request = oauthQuery === undefined
    ? { ok: false as const, message: "This page is opened by an AI client asking to connect. Start connecting the client again." }
    : await consentRequest(authService, oauthQuery, requestHeaders);

  if (!request.ok) {
    return (
      <OwnerShell title="Connect an AI client" description="Nothing was connected.">
        <OwnerError message={request.message} />
      </OwnerShell>
    );
  }

  return (
    <OwnerShell title={`Connect ${request.client.name}?`} description="It will act as you through Fairth's MCP server until you disconnect it from AI clients.">
      <div className="space-y-5">
        <OwnerError message={error} />
        <div className="flex items-center gap-3 rounded-xl border bg-muted/40 p-4">
          <BotIcon className="size-5 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <p className="truncate font-semibold">{request.client.name}</p>
            <p className="text-xs text-muted-foreground">
              Returns to <span className="break-all font-mono">{request.client.returnAddress}</span>
              {request.client.uri === undefined ? null : <> · {request.client.uri}</>}
            </p>
          </div>
        </div>
        <div>
          <p className="mb-2 text-sm font-medium">It will be able to:</p>
          <ul className="space-y-2">
            {request.scopes.map(({ scope, description }) => (
              <li className="flex gap-2 text-sm" key={scope}>
                <CheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                <span>{description}</span>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          Only connect clients you started yourself. Check that the return address belongs to the client you are setting up; the name is chosen by whoever registered it.
        </p>
        <form action="/actions/consent" className="grid gap-2 sm:grid-cols-2" method="post">
          <input name="oauth_query" type="hidden" value={request.oauthQuery} />
          <Button name="accept" size="lg" type="submit" value="false" variant="outline">Deny</Button>
          <Button name="accept" size="lg" type="submit" value="true">Allow</Button>
        </form>
      </div>
    </OwnerShell>
  );
}
