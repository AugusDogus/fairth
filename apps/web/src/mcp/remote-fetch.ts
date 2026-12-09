import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";

export class RemoteFetchError extends Error {}

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, part) => (value << 8) + Number(part), 0) >>> 0;
}

const privateIpv4Ranges: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function isPublicIpv4(address: string): boolean {
  const value = ipv4Number(address);
  return !privateIpv4Ranges.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4Number(base) & mask);
  });
}

function expandIpv6(address: string): number[] {
  const [head = "", tail] = address.toLowerCase().split("::");
  const parse = (part: string) => part.length === 0 ? [] : part.split(":").flatMap((group) => {
    if (group.includes(".")) {
      const v4 = ipv4Number(group);
      return [v4 >>> 16, v4 & 0xffff];
    }
    return [Number.parseInt(group, 16)];
  });
  const start = parse(head);
  const end = tail === undefined ? [] : parse(tail);
  return [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end];
}

function isPublicIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  const [first = 0, second = 0] = groups;
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96) addresses reach an IPv4 host.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isPublicIpv4(`${groups[6]! >>> 8}.${groups[6]! & 0xff}.${groups[7]! >>> 8}.${groups[7]! & 0xff}`);
  }
  if (first === 0x64 && second === 0xff9b) return false;
  // Only global unicast (2000::/3) is public, minus documentation and 6to4, which can wrap a private IPv4.
  if ((first & 0xe000) !== 0x2000) return false;
  if (first === 0x2001 && second === 0x0db8) return false;
  return first !== 0x2002;
}

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version === 6) return isPublicIpv6(address);
  return false;
}

/**
 * Resolves the host and refuses non-public addresses. Used as the request's `lookup`, so the checked
 * address is the one connected to, and DNS rebinding between check and connect cannot reach the LAN.
 */
function publicOnlyLookup(
  hostname: string,
  options: { all?: boolean; family?: number },
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
): void {
  dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (error, addresses) => {
    if (error !== null) return callback(error, []);
    const usable = addresses.filter((entry) => isPublicAddress(entry.address));
    if (usable.length === 0 || usable.length !== addresses.length) {
      return callback(new RemoteFetchError(`${hostname} resolves to a private or reserved address. Fairth only fetches files from public internet addresses; upload the file with create_upload_link instead.`), []);
    }
    if (options.all === true) return callback(null, usable);
    const first = usable[0]!;
    return callback(null, first.address, first.family);
  });
}

export type RemoteFile = Readonly<{ body: Readable; contentType: string | undefined; filename: string | undefined; finalUrl: URL }>;

function filenameFromDisposition(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)?.[1];
  if (encoded !== undefined) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      // Fall back to the plain filename parameter.
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/i.exec(value)?.[1]?.trim();
}

/** Opens a public http(s) URL for streaming, following up to `maxRedirects` redirects, each checked again. */
export async function fetchPublicFile(
  input: string,
  options: Readonly<{ timeoutMs?: number; maxRedirects?: number }> = {},
): Promise<RemoteFile> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new RemoteFetchError("The url is not a valid absolute URL.");
  }
  const maxRedirects = options.maxRedirects ?? 3;
  for (let redirects = 0; ; redirects += 1) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new RemoteFetchError("Only http and https URLs can be fetched.");
    if (url.username !== "" || url.password !== "") throw new RemoteFetchError("URLs with embedded credentials are not fetched.");
    const literal = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(literal) !== 0 && !isPublicAddress(literal)) {
      throw new RemoteFetchError(`${url.hostname} is a private or reserved address. Fairth only fetches files from public internet addresses; upload the file with create_upload_link instead.`);
    }
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const client = url.protocol === "https:" ? https : http;
      const request = client.get(url, {
        lookup: publicOnlyLookup as never,
        headers: { "user-agent": "Fairth/1 (+MCP upload_media)", accept: "image/*, video/*, */*;q=0.5" },
        timeout: options.timeoutMs ?? 30_000,
      }, resolve);
      request.once("timeout", () => request.destroy(new RemoteFetchError("The server did not respond within 30 seconds.")));
      request.once("error", (error) => reject(error instanceof RemoteFetchError ? error : new RemoteFetchError(`Could not fetch the file: ${error.message}`)));
    });
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location !== undefined) {
      response.resume();
      if (redirects >= maxRedirects) throw new RemoteFetchError(`The URL redirected more than ${maxRedirects} times.`);
      url = new URL(response.headers.location, url);
      continue;
    }
    if (status < 200 || status >= 300) {
      response.resume();
      throw new RemoteFetchError(`The server answered HTTP ${status}. Check that the URL is a direct download link.`);
    }
    const disposition = response.headers["content-disposition"];
    return {
      body: response,
      contentType: response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase(),
      filename: filenameFromDisposition(Array.isArray(disposition) ? disposition[0] : disposition),
      finalUrl: url,
    };
  }
}
