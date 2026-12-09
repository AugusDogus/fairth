import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { OwnerError } from "@/components/owner-error";
import { OwnerShell } from "@/components/owner-shell";
import { signedOAuthQuery, type PageSearchParams } from "@/oauth-pages";
import { safeNext } from "@/owner-http";

type LoginPageProps = Readonly<{ searchParams: Promise<PageSearchParams> }>;

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const error = typeof params.error === "string" ? params.error : undefined;
  const next = safeNext(typeof params.next === "string" ? params.next : "/devices");
  // Set when an AI client's authorization request sent the owner here to sign in first.
  const oauthQuery = signedOAuthQuery(params);
  const { getRuntime } = await import("@/runtime");
  const { authService } = await getRuntime();
  const session = await authService.auth.api.getSession({ headers: new Headers(await headers()) });
  if (session !== null && oauthQuery === undefined) redirect(next);

  return (
    <OwnerShell
      title="Sign in to Fairth"
      description={oauthQuery === undefined
        ? "Approve companion devices and manage the sessions allowed to upload media."
        : "An AI client is asking to connect to Fairth. Sign in to review what it can do."}
    >
      <div className="space-y-5">
        <OwnerError message={error} />
        <form action="/actions/login" method="post">
          <input name="next" type="hidden" value={next} />
          {oauthQuery === undefined ? null : <input name="oauth_query" type="hidden" value={oauthQuery} />}
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="email">Email</FieldLabel>
              <Input autoComplete="username" id="email" name="email" required type="email" />
            </Field>
            <Field>
              <FieldLabel htmlFor="password">Password</FieldLabel>
              <Input autoComplete="current-password" id="password" name="password" required type="password" />
            </Field>
            <Button size="lg" type="submit">Sign in</Button>
          </FieldGroup>
        </form>
      </div>
    </OwnerShell>
  );
}
