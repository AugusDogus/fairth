import { describe, expect, test } from "bun:test";
import type { BackgroundUploadEntry } from "../modules/fairth-background-upload";
import { groupUploadHistory, retryAndReload, uploadEntryDetail, uploadFailureDetail } from "./upload-history";

function entry(status: BackgroundUploadEntry["status"], overrides: Partial<BackgroundUploadEntry> = {}): BackgroundUploadEntry {
  return {
    attempts: 0,
    capturedAt: 1,
    filename: `${status}.jpg`,
    id: status,
    uri: `content://photos/${status}`,
    lastError: null,
    nextAttemptAt: 0,
    status,
    updatedAt: 1,
    ...overrides,
  };
}

describe("upload history", () => {
  test("groups failures, active work, and completed uploads", () => {
    const groups = groupUploadHistory([
      entry("uploaded"),
      entry("pending"),
      entry("retry"),
      entry("uploading"),
    ]);

    expect(groups.failures.map((item) => item.status)).toEqual(["retry"]);
    expect(groups.active.map((item) => item.status)).toEqual(["pending", "uploading"]);
    expect(groups.completed.map((item) => item.status)).toEqual(["uploaded"]);
  });

  test("describes upload and retry timing", () => {
    const now = 10 * 60_000;
    expect(uploadEntryDetail(entry("uploaded", { updatedAt: now - 2 * 60_000 }), now)).toBe("Uploaded 2m ago");
    expect(uploadEntryDetail(entry("retry", { nextAttemptAt: now + 5 * 60_000 }), now)).toBe("Automatic retry in 5m");
    expect(uploadEntryDetail(entry("pending"), now)).toBe("Waiting to upload");
  });

  test("removes redundant upload failure prefixes", () => {
    expect(uploadFailureDetail("Upload failed: Connection reset")).toBe("Connection reset");
    expect(uploadFailureDetail(null)).toBe("The upload stopped before it finished.");
  });
});

describe("retrying from upload history", () => {
  const page = { entries: [entry("uploaded")], hasMore: false };

  test("reloads the list after an accepted retry", async () => {
    expect(await retryAndReload(async () => true, async () => page)).toEqual({ kind: "reloaded", page, error: null });
  });

  test("reloads the list when the upload is no longer waiting for a retry", async () => {
    expect(await retryAndReload(async () => false, async () => page)).toEqual({
      kind: "reloaded",
      page,
      error: "That upload is no longer waiting for a retry. The list has been refreshed.",
    });
  });

  test("does not claim a refresh when reloading fails", async () => {
    const reload = async () => { throw new Error("Database locked"); };
    expect(await retryAndReload(async () => false, reload)).toEqual({
      kind: "stale",
      error: "That upload is no longer waiting for a retry, but Fairth could not refresh the list. Reopen Recent uploads to see its status.",
    });
    expect(await retryAndReload(async () => true, reload)).toEqual({
      kind: "stale",
      error: "The retry was scheduled, but Fairth could not refresh the list. Reopen Recent uploads to see its status.",
    });
  });
});
