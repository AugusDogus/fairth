import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { loadApplianceProgress, parseApplianceProgress, summarizeImports } from "./progress";
import { defaultSettings } from "./types";

describe("pipeline progress", () => {
  test("keeps appliance import and Google Photos progress separate", () => {
    expect(parseApplianceProgress({
      imports: { pending: 2, imported: 7, failed: 1, duplicate: 0 },
      googlePhotos: { state: "uploading", detail: "Backing up.", completed: 4, total: 7, remaining: 3 },
    })).toEqual({
      imports: { pending: 2, imported: 7, failed: 1, duplicate: 0 },
      googlePhotos: { state: "uploading", detail: "Backing up.", completed: 4, total: 7, remaining: 3 },
    });
  });

  test("rejects success-shaped responses with invalid counts", () => {
    expect(parseApplianceProgress({
      imports: { pending: -1, imported: 7, failed: 0, duplicate: 0 },
      googlePhotos: { state: "idle", detail: "Idle." },
    })).toBeUndefined();
  });

  test("summarizes appliance imports without mixing in phone-local totals", () => {
    expect(summarizeImports({ pending: 0, imported: 2, failed: 0, duplicate: 2 })).toEqual({
      duplicates: 2,
      failed: 0,
      pending: 0,
      processed: 4,
      total: 4,
    });
  });
});

describe("loading appliance progress", () => {
  const settings = {
    ...defaultSettings,
    lanEndpoint: "http://lan.example",
    primaryEndpoint: "https://remote.example",
  };
  const progress = {
    imports: { pending: 0, imported: 1, failed: 0, duplicate: 0 },
    googlePhotos: { state: "idle", detail: "Idle." },
  };
  const fetchSpy = spyOn(globalThis, "fetch");
  afterEach(() => fetchSpy.mockReset());

  test("reports a revoked session after trying every endpoint", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 401 })).mockRejectedValueOnce(new Error("Network request failed"));
    expect(await loadApplianceProgress(settings, "token")).toEqual({ kind: "unauthorized" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test("uses a later endpoint that accepts the session", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(Response.json(progress));
    expect(await loadApplianceProgress(settings, "token")).toEqual({
      kind: "ok",
      progress: { imports: progress.imports, googlePhotos: { state: "idle", detail: "Idle." } },
    });
  });

  test("does not mistake server and network failures for a revoked session", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 500 })).mockRejectedValueOnce(new Error("Network request failed"));
    expect(await loadApplianceProgress(settings, "token")).toEqual({ kind: "unavailable" });
  });
});
