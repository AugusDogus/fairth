/** OAuth scopes an MCP client can be granted, beyond the OpenID defaults. */
export const McpScope = {
  read: "fairth:read",
  manage: "fairth:manage",
  upload: "fairth:upload",
} as const;

export type McpScope = (typeof McpScope)[keyof typeof McpScope];

export const fairthScopes: readonly McpScope[] = [McpScope.read, McpScope.manage, McpScope.upload];

/** Every scope the authorization server knows, in the order the consent page lists them. */
export const supportedScopes = ["openid", "profile", "email", "offline_access", ...fairthScopes] as const;

/** Scopes requested in an MCP authorization challenge: all of Fairth's, plus a refresh token. */
export const challengeScopes: readonly string[] = [...fairthScopes, "offline_access"];

/** What each scope lets a client do, as shown on the consent and connected-client pages. */
export const scopeDescriptions: Readonly<Record<string, string>> = {
  openid: "Confirm which Fairth owner approved it",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected while you keep using it",
  [McpScope.read]: "See appliance status, import progress and history, and paired phones",
  [McpScope.manage]: "Run setup actions, pair and disconnect phones, and retry failed imports",
  [McpScope.upload]: "Send photos and videos to your Google Photos library",
};

export function describeScope(scope: string): string {
  return scopeDescriptions[scope] ?? scope;
}
