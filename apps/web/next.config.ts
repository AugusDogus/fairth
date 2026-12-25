import type { NextConfig } from "next";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

const ownerHeaders = [
  { key: "content-security-policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'" },
  // Under no-referrer, browsers post Fairth's own forms with Origin: null, which sameOrigin refuses.
  { key: "referrer-policy", value: "same-origin" },
  { key: "x-content-type-options", value: "nosniff" },
  { key: "x-frame-options", value: "DENY" },
];

const onboardingHeaders = ownerHeaders.map((header) => header.key === "content-security-policy"
  ? { ...header, value: `${header.value}; frame-src 'self' http: https:` }
  : header);

// Approving an AI client posts the form, then redirects to the client's own callback (a localhost
// port, its HTTPS origin, or an app scheme). Browsers apply form-action to that redirect, so the
// consent page cannot restrict it, nor can sign-in, which goes straight to the callback when the
// owner approved the client before.
const oauthFormHeaders = ownerHeaders.map((header) => header.key === "content-security-policy"
  ? { ...header, value: header.value.replace(" form-action 'self';", "") }
  : header);

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: workspaceRoot,
  poweredByHeader: false,
  transpilePackages: ["@fairth/android-rpc"],
  async headers() {
    return [
      { source: "/setup", headers: ownerHeaders },
      { source: "/login", headers: oauthFormHeaders },
      { source: "/onboarding", headers: onboardingHeaders },
      { source: "/devices", headers: ownerHeaders },
      { source: "/device-approved", headers: ownerHeaders },
      { source: "/device", headers: ownerHeaders },
      { source: "/consent", headers: oauthFormHeaders },
      { source: "/ai-clients", headers: ownerHeaders },
    ];
  },
};

export default nextConfig;
