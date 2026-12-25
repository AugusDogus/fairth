import { describe, expect, test } from "bun:test";
import { parseSessionRequest, safeFilename } from "./domain";

describe("safeFilename", () => {
  test("removes traversal and shell characters", () => {
    expect(safeFilename("../../my photo;$(oops).jpg")).toBe("my_photo_oops_.jpg");
  });

  test("shortens the stem and keeps the extension", () => {
    const shortened = safeFilename(`${"a".repeat(250)}.jpg`);
    expect(shortened).toBe(`${"a".repeat(176)}.jpg`);
    expect(safeFilename(shortened)).toBe(shortened);
    expect(safeFilename(`a.${"b".repeat(250)}`)).toHaveLength(180);
  });
});

describe("parseSessionRequest", () => {
  test("accepts a bounded upload", () => {
    const result = parseSessionRequest({ filename: "IMG 1.jpg", size: 42, metadata: { deviceId: "pixel" } }, 100);
    expect(result).toEqual({ ok: true, value: { filename: "IMG_1.jpg", size: 42, metadata: { deviceId: "pixel" } } });
  });

  test("rejects oversized uploads", () => {
    const result = parseSessionRequest({ filename: "video.mp4", size: 101 }, 100);
    expect(result.ok).toBeFalse();
  });

  test("rejects an invalid capture time instead of silently replacing it", () => {
    const result = parseSessionRequest({ filename: "photo.jpg", size: 42, metadata: { capturedAt: "not-a-date" } }, 100);

    expect(result).toEqual({ ok: false, message: "metadata.capturedAt must be a valid date-time string no longer than 64 characters." });
  });
});
