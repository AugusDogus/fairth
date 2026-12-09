import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** How long an upload link works, long enough for a large video over a slow connection to start. */
export const uploadLinkSeconds = 60 * 60;

const UploadLinkClaimsSchema = z.object({
  v: z.literal(1),
  /** Owner and MCP client the link was created for; disconnecting the client voids its links. */
  sub: z.string().min(1),
  cid: z.string().min(1),
  filename: z.string().min(1).max(255),
  size: z.number().int().positive().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  capturedAt: z.string().max(64).optional(),
  album: z.string().max(255).optional(),
  exp: z.number().int(),
  nonce: z.string().min(16),
});
export type UploadLinkClaims = z.infer<typeof UploadLinkClaimsSchema>;

export type UploadLinkRequest = Omit<UploadLinkClaims, "v" | "exp" | "nonce">;

function signature(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

/**
 * Stateless, signed, single-use upload links. The token carries what the upload will be checked
 * against, so nothing is stored until the file arrives; used nonces are remembered until they expire.
 */
export function createUploadLinks(key: Buffer, now: () => number = Date.now) {
  const used = new Map<string, number>();

  function forgetExpired(): void {
    const seconds = Math.floor(now() / 1000);
    for (const [nonce, exp] of used) if (exp < seconds) used.delete(nonce);
  }

  function create(request: UploadLinkRequest): { token: string; expiresAt: string } {
    const exp = Math.floor(now() / 1000) + uploadLinkSeconds;
    const claims: UploadLinkClaims = { v: 1, ...request, exp, nonce: randomBytes(16).toString("base64url") };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return { token: `${payload}.${signature(key, payload)}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  /** Verifies a token and marks it used. Returns the claims, or a message saying why it was refused. */
  function redeem(token: string): { ok: true; claims: UploadLinkClaims } | { ok: false; message: string } {
    const [payload, provided, extra] = token.split(".");
    if (payload === undefined || provided === undefined || extra !== undefined) return { ok: false, message: "This upload link is malformed." };
    const expected = Buffer.from(signature(key, payload));
    const actual = Buffer.from(provided);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false, message: "This upload link is not valid." };
    let parsed: ReturnType<typeof UploadLinkClaimsSchema.safeParse>;
    try {
      parsed = UploadLinkClaimsSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    } catch {
      return { ok: false, message: "This upload link is malformed." };
    }
    if (!parsed.success) return { ok: false, message: "This upload link is malformed." };
    const claims = parsed.data;
    if (claims.exp < Math.floor(now() / 1000)) return { ok: false, message: "This upload link has expired. Ask for a new one with create_upload_link." };
    forgetExpired();
    if (used.has(claims.nonce)) return { ok: false, message: "This upload link was already used. Ask for a new one with create_upload_link." };
    used.set(claims.nonce, claims.exp);
    return { ok: true, claims };
  }

  /** Lets a failed upload be retried with the same link. */
  function release(nonce: string): void {
    used.delete(nonce);
  }

  return { create, redeem, release };
}

export type UploadLinks = ReturnType<typeof createUploadLinks>;
