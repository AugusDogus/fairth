import { describe, expect, test } from "bun:test";
import { mcpResourceFor } from "../config";
import { decodeInlineMedia, mediaFilename, urlFilename } from "./media";
import { fetchPublicFile, isPublicAddress } from "./remote-fetch";
import { createUploadLinks } from "./upload-link";

describe("MCP configuration", () => {
  test("turns on for HTTPS and loopback origins, and refuses to on plain-HTTP LAN origins", () => {
    expect(mcpResourceFor("https://googolplex.example.ts.net:3443", undefined)).toBe("https://googolplex.example.ts.net:3443/api/mcp");
    expect(mcpResourceFor("http://localhost:3000", "")).toBe("http://localhost:3000/api/mcp");
    expect(mcpResourceFor("http://127.0.0.1:3000", "true")).toBe("http://127.0.0.1:3000/api/mcp");
    expect(mcpResourceFor("https://fairth.example", "false")).toBeUndefined();
    expect(mcpResourceFor("http://192.168.1.10:3000", undefined)).toBeUndefined();
    expect(() => mcpResourceFor("http://192.168.1.10:3000", "true")).toThrow("requires an HTTPS PUBLIC_BASE_URL");
    expect(() => mcpResourceFor("https://fairth.example", "yes")).toThrow("must be true or false");
  });
});

describe("remote fetch", () => {
  test("treats only public unicast addresses as public", () => {
    for (const address of ["8.8.8.8", "104.20.23.154", "2606:4700:10::ac42:93f3", "2001:4860:4860::8888"]) {
      expect(isPublicAddress(address)).toBe(true);
    }
    for (const address of [
      "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "100.109.37.39", "169.254.169.254", "0.0.0.0", "224.0.0.1",
      "::1", "::", "fe80::1", "fd7a:115c:a1e0::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "not-an-ip",
    ]) {
      expect(isPublicAddress(address)).toBe(false);
    }
  });

  test("refuses private hosts, credentials, and other schemes before connecting", async () => {
    await expect(fetchPublicFile("http://127.0.0.1:3000/a.jpg")).rejects.toThrow("private or reserved address");
    await expect(fetchPublicFile("http://[::1]/a.jpg")).rejects.toThrow("private or reserved address");
    await expect(fetchPublicFile("http://localhost/a.jpg")).rejects.toThrow("private or reserved address");
    await expect(fetchPublicFile("file:///etc/passwd")).rejects.toThrow("Only http and https");
    await expect(fetchPublicFile("https://user:secret@example.com/a.jpg")).rejects.toThrow("embedded credentials");
    await expect(fetchPublicFile("not a url")).rejects.toThrow("not a valid absolute URL");
  });
});

describe("media filenames", () => {
  test("keeps a media name, infers an extension from the content type, and refuses non-media", () => {
    expect(mediaFilename(["Beach Day.JPG"])).toEqual({ ok: true, filename: "Beach_Day.JPG" });
    expect(mediaFilename([undefined, "download", "IMG_1.heic"], "image/heic")).toEqual({ ok: true, filename: "IMG_1.heic" });
    expect(mediaFilename(["photo"], "image/jpeg")).toEqual({ ok: true, filename: "photo.jpg" });
    expect(mediaFilename([undefined], "video/quicktime")).toEqual({ ok: true, filename: "upload.mov" });
    expect(mediaFilename(["page.jpg"], "text/html")).toMatchObject({ ok: false, message: expect.stringContaining("not a photo or video") });
    expect(mediaFilename(["archive.zip"])).toMatchObject({ ok: false, message: expect.stringContaining(".jpg") });
  });

  test("falls back to the filename when a server does not know the content type", () => {
    for (const unknown of ["", "application/octet-stream", "binary/octet-stream"]) {
      expect(mediaFilename(["IMG_1.jpg"], unknown)).toEqual({ ok: true, filename: "IMG_1.jpg" });
      expect(mediaFilename(["download"], unknown)).toMatchObject({ ok: false, message: expect.stringContaining("imports only these file types") });
    }
  });

  test("reads the last URL segment, keeping it raw when its percent escapes are malformed", () => {
    expect(urlFilename(new URL("https://host/a/Beach%20Day.jpg?x=1"))).toBe("Beach Day.jpg");
    expect(urlFilename(new URL("https://host/100%.jpg"))).toBe("100%.jpg");
  });
});

describe("inline media", () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xfb]);

  test("decodes plain, wrapped, unpadded and URL-safe base64, and data URLs", () => {
    const encoded = bytes.toString("base64");
    for (const value of [encoded, `${encoded.slice(0, 4)}\r\n${encoded.slice(4)}\n`, encoded.replace(/=+$/, ""), bytes.toString("base64url")]) {
      expect(decodeInlineMedia(value)).toEqual({ ok: true, bytes });
    }
    expect(decodeInlineMedia(`data:image/jpeg;base64,${encoded}`)).toEqual({ ok: true, bytes, contentType: "image/jpeg" });
    expect(decodeInlineMedia(`DATA:Image/JPEG;name=a.jpg;BASE64,${encoded}`)).toEqual({ ok: true, bytes, contentType: "image/jpeg" });
  });

  test("refuses text that is not base64", () => {
    for (const value of ["not base64!", "AAAAA", "AA=A", "data:image/svg+xml,<svg/>"]) {
      expect(decodeInlineMedia(value)).toMatchObject({ ok: false, message: expect.stringContaining("not valid base64") });
    }
    expect(decodeInlineMedia("data:image/jpeg;base64,")).toMatchObject({ ok: false, message: expect.stringContaining("empty file") });
  });
});

describe("upload links", () => {
  test("expire, and a failed transfer can retry its link", () => {
    let now = Date.UTC(2026, 0, 1);
    const links = createUploadLinks(Buffer.alloc(32, 7), () => now);
    const other = createUploadLinks(Buffer.alloc(32, 8), () => now);
    const { token } = links.create({ sub: "owner", cid: "client", filename: "a.jpg" });
    expect(other.redeem(token)).toMatchObject({ ok: false, message: expect.stringContaining("not valid") });
    const first = links.redeem(token);
    if (!first.ok) throw new Error(first.message);
    links.release(first.claims.nonce);
    expect(links.redeem(token).ok).toBe(true);

    const { token: later } = links.create({ sub: "owner", cid: "client", filename: "b.jpg" });
    now += 61 * 60 * 1000;
    expect(links.redeem(later)).toMatchObject({ ok: false, message: expect.stringContaining("expired") });
  });
});
