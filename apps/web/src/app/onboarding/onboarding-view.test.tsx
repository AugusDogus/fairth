import { describe, expect, test } from "bun:test";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToReadableStream } from "react-dom/server";
import type { OnboardingResult } from "./android-status";
import { OnboardingView } from "./onboarding-view";

const router: AppRouterInstance = {
  back: () => undefined,
  bfcacheId: "test",
  forward: () => undefined,
  prefetch: () => undefined,
  push: () => undefined,
  refresh: () => undefined,
  replace: () => undefined,
};
const ready: OnboardingResult = {
  ok: true,
  value: { automaticReady: true, googleAccountReady: true, steps: [{ id: "android", label: "Android", detail: "Ready.", state: "complete" }] },
};

/** Renders the page with a pending Android check, returning the HTML sent before and after it finishes. */
async function render(pairedPhones: readonly string[], result: OnboardingResult) {
  const { promise: status, resolve } = Promise.withResolvers<OnboardingResult>();
  const stream = await renderToReadableStream(
    <AppRouterContext value={router}>
      <OnboardingView androidViewerUrl="http://viewer.test/" error={undefined} pairedPhones={pairedPhones} status={status} />
    </AppRouterContext>,
  );
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  const shell = (await reader.read()).value ?? "";
  resolve(result);
  let rest = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += chunk.value;
  return { shell, rest };
}

describe("onboarding view", () => {
  test("shows pairing and the viewer before the Android check finishes", async () => {
    const { shell, rest } = await render([], ready);
    expect(shell).toContain("http://viewer.test/");
    expect(shell).toContain("Pair your phone</h2>");
    expect(shell).not.toContain("setup checks complete");
    expect(rest).toContain("setup checks complete");
    expect(shell + rest).not.toContain("Fairth is ready");
  });

  test("says setup is finished only once the Android check confirms it", async () => {
    const { shell, rest } = await render(["phone"], ready);
    expect(shell).toContain("http://viewer.test/");
    expect(shell).toContain("Checking Android");
    expect(shell).toContain("Pair another phone");
    expect(shell).not.toContain("Pair your phone</h2>");
    expect(shell).not.toContain("Fairth is ready");
    expect(rest).toContain("Fairth is ready");
  });

  test("reports an unreachable Android worker", async () => {
    const { rest } = await render(["phone"], { ok: false, message: "The Android worker is not reachable: refused" });
    expect(rest).toContain("Finish setup");
    expect(rest).toContain("The Android worker is not reachable: refused");
  });
});
