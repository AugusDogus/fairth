import { extname } from "node:path";
import { safeFilename } from "../domain";

/** File types the Android worker imports; anything else would wait in the queue forever. */
export const mediaExtensions: readonly string[] = [
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".dng",
  ".mp4", ".mov", ".m4v", ".3gp", ".mkv", ".webm",
];

const extensionByContentType: Readonly<Record<string, string>> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/x-adobe-dng": ".dng",
  "image/dng": ".dng",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "video/3gpp": ".3gp",
  "video/x-matroska": ".mkv",
  "video/webm": ".webm",
};

/** Types servers send when they do not know a file's type; the second is S3's default. */
const unknownContentTypes: readonly string[] = ["", "application/octet-stream", "binary/octet-stream"];

export type MediaFilename = Readonly<{ ok: true; filename: string }> | Readonly<{ ok: false; message: string }>;

/**
 * Chooses the stored filename: the requested or served name when it has a media extension, else that
 * name with the extension for its content type. Refuses content that is clearly not a photo or video.
 */
export function mediaFilename(candidates: readonly (string | undefined)[], servedType?: string): MediaFilename {
  const contentType = servedType === undefined || unknownContentTypes.includes(servedType) ? undefined : servedType;
  if (contentType !== undefined && !contentType.startsWith("image/") && !contentType.startsWith("video/")) {
    return { ok: false, message: `The file is ${contentType}, not a photo or video. Use a direct link to the image or video file itself.` };
  }
  const names = candidates.filter((name): name is string => name !== undefined && name.trim().length > 0).map(safeFilename);
  const named = names.find((name) => mediaExtensions.includes(extname(name).toLowerCase()));
  if (named !== undefined) return { ok: true, filename: named };
  const extension = contentType === undefined ? undefined : extensionByContentType[contentType];
  if (extension !== undefined) {
    const base = names[0]?.replace(/\.[^.]*$/, "") || "upload";
    return { ok: true, filename: `${base}${extension}` };
  }
  return {
    ok: false,
    message: `Fairth imports only these file types: ${mediaExtensions.join(", ")}. Give a filename with one of these extensions.`,
  };
}

/** The URL's last path segment, left encoded when its percent escapes are malformed. */
export function urlFilename(url: URL): string {
  const segment = url.pathname.split("/").at(-1) ?? "";
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export type InlineMedia = Readonly<{ ok: true; bytes: Buffer; contentType?: string }> | Readonly<{ ok: false; message: string }>;

/**
 * Decodes inline base64, optionally wrapped in a data: URL. Buffer.from skips characters it does not
 * know, so anything that is not base64 is refused first rather than stored as a corrupt file.
 */
export function decodeInlineMedia(value: string): InlineMedia {
  const header = /^\s*data:([^,]*);base64,/i.exec(value);
  const encoded = value.slice(header?.[0].length ?? 0).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(encoded) || encoded.replace(/=+$/, "").length % 4 === 1) {
    return { ok: false, message: "data_base64 is not valid base64. Nothing was uploaded. Send the file's bytes base64-encoded, or use create_upload_link." };
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length === 0) return { ok: false, message: "data_base64 decoded to an empty file." };
  const contentType = header?.[1]?.split(";", 1)[0]?.trim().toLowerCase();
  return { ok: true, bytes, ...(contentType === undefined ? {} : { contentType }) };
}
