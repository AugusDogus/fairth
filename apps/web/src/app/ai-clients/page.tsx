import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { BotIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { LocalTime } from "@/components/local-time";
import { OwnerError } from "@/components/owner-error";
import { OwnerShell } from "@/components/owner-shell";
import { describeScope } from "@/mcp/scopes";

type AiClientsPageProps = Readonly<{ searchParams: Promise<{ error?: string }> }>;

export default async function AiClientsPage({ searchParams }: AiClientsPageProps) {
  const { error } = await searchParams;
  const { getRuntime } = await import("@/runtime");
  const { authService, config } = await getRuntime();
  const current = await authService.auth.api.getSession({ headers: new Headers(await headers()) });
  if (current === null) redirect(`/login?next=${encodeURIComponent("/ai-clients")}`);
  const clients = authService.connectedClients(current.user.id);

  return (
    <OwnerShell
      title="AI clients"
      description="AI assistants connected over MCP can check Fairth's status, manage setup and phones, and upload photos, as allowed when you approved them."
    >
      <div className="space-y-6">
        <OwnerError message={error} />
        {config.mcpResource === undefined ? (
          <p className="rounded-xl border bg-muted/40 p-4 text-sm leading-6">
            MCP is off. It needs an HTTPS <code>PUBLIC_BASE_URL</code>, such as a Tailscale Serve address, and <code>FAIRTH_MCP_ENABLED</code> must not be <code>false</code>.
          </p>
        ) : (
          <section className="space-y-2 rounded-xl border bg-muted/40 p-4 text-sm">
            <p className="font-medium">Connect a client</p>
            <p className="text-muted-foreground">Add this address as a remote MCP server (Streamable HTTP). The client opens Fairth in your browser to sign in and approve it.</p>
            <p className="break-all rounded-md bg-background px-3 py-2 font-mono text-xs">{config.mcpResource}</p>
            <p className="text-muted-foreground">For Claude Code:</p>
            <p className="break-all rounded-md bg-background px-3 py-2 font-mono text-xs">claude mcp add --transport http fairth {config.mcpResource}</p>
          </section>
        )}
        <div className="space-y-2">
          {clients.map((client) => (
            <Item key={client.id} variant="outline">
              <ItemMedia variant="icon">
                <BotIcon aria-hidden="true" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{client.name}</ItemTitle>
                <ItemDescription>
                  Connected <LocalTime value={client.connectedAt} />
                  {client.lastUsedAt === undefined ? null : <>, last refreshed <LocalTime value={client.lastUsedAt} /></>}
                </ItemDescription>
                <ItemDescription>
                  {client.scopes.filter((scope) => scope.startsWith("fairth:")).map(describeScope).join(" · ") || "No Fairth access"}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <form action="/actions/disconnect-client" method="post">
                  <input name="consentId" type="hidden" value={client.id} />
                  <Button size="sm" type="submit" variant="destructive">Disconnect</Button>
                </form>
              </ItemActions>
            </Item>
          ))}
        </div>
        {clients.length === 0 ? <p className="text-sm text-muted-foreground">No AI clients are connected.</p> : null}
      </div>
    </OwnerShell>
  );
}
