import { expect, test } from "bun:test";
import { returnAddress } from "./oauth-pages";

test.each([
  ["https://claude.ai/api/callback", "claude.ai"],
  ["http://127.0.0.1:43123/callback", "127.0.0.1:43123"],
  ["com.example.app:/callback", "com.example.app:/callback"],
  ["cursor://anysphere.cursor-mcp/oauth/callback", "cursor://anysphere.cursor-mcp"],
  ["evil://claude.ai/cb", "evil://claude.ai"],
])("describes where %s returns to", (redirectUri, expected) => {
  expect(returnAddress(redirectUri)).toBe(expected);
});
