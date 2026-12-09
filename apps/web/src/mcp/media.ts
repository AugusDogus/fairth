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

export type MediaFilename = Readonly<{ ok: true; filename: string }> | Readonly<{ ok: false; message: string }>;

/**
 * Chooses the stored filename: the requested or served name when it has a media extension, else that
 * name with the extension for its content type. Refuses content that is clearly not a photo or video.
 */
export function mediaFilename(candidates: readonly (string | undefined)[], contentType?: string): MediaFilename {
  if (contentType !== undefined && contentType !== "application/octet-stream" && !contentType.startsWith("image/") && !contentType.startsWith("video/")) {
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
