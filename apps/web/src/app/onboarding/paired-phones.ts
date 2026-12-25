import type { AuthService } from "@/auth";
import type { CompanionPresence } from "@/presence";

type Sessions = Pick<AuthService, "activeCompanionSessionTokens" | "activeSessions">;
type Presence = Pick<CompanionPresence, "lastSeen">;

/**
 * Session ids of the phones that have checked in since pairing. A phone stays paired however long ago
 * that was, because it only reaches Fairth when its Wi-Fi, charging and schedule settings allow.
 */
export async function pairedPhones(sessions: Sessions, presence: Presence, userId: string): Promise<readonly string[]> {
  const companionTokens = new Set(sessions.activeCompanionSessionTokens(userId));
  const companions = sessions.activeSessions(userId).filter((session) => companionTokens.has(session.token));
  const lastSeen = await Promise.all(companions.map((session) => presence.lastSeen(session.token)));
  return companions.filter((_, index) => lastSeen[index] !== undefined).map((session) => session.id);
}

/** Lets the pairing screen notice a new phone without the Android status check a page refresh runs. */
export async function pairingStatus(request: Request, authService: Sessions & Pick<AuthService, "auth">, presence: Presence): Promise<Response> {
  const session = await authService.auth.api.getSession({ headers: request.headers });
  if (session === null) {
    return Response.json({ error: "unauthorized", message: "Sign in to Fairth to check pairing." }, { status: 401 });
  }
  return Response.json(
    { pairedPhones: await pairedPhones(authService, presence, session.user.id) },
    { headers: { "cache-control": "no-store" } },
  );
}
