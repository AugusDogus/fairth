import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createAndroidWorkerClient } from "@/android-worker-client";
import type { Config } from "@/config";
import type { OnboardingResult } from "./android-status";
import { OnboardingView } from "./onboarding-view";
import { pairedPhones } from "./paired-phones";

type OnboardingPageProps = Readonly<{ searchParams: Promise<{ error?: string }> }>;

async function androidStatus(config: Config): Promise<OnboardingResult> {
  try {
    return { ok: true, value: await createAndroidWorkerClient(config).status.query() };
  } catch (caught) {
    const detail = caught instanceof Error ? caught.message : "unknown connection error";
    return { ok: false, message: `The Android worker is not reachable: ${detail}` };
  }
}

export default async function OnboardingPage({ searchParams }: OnboardingPageProps) {
  const { error } = await searchParams;
  const { getRuntime } = await import("@/runtime");
  const requestHeaders = new Headers(await headers());
  const { authService, companionPresence, config } = await getRuntime();
  const current = await authService.auth.api.getSession({ headers: requestHeaders });
  if (current === null) redirect(`/login?next=${encodeURIComponent("/onboarding")}`);

  return (
    <OnboardingView
      androidViewerUrl={config.androidViewerUrl}
      error={error}
      pairedPhones={await pairedPhones(authService, companionPresence, current.user.id)}
      status={androidStatus(config)}
    />
  );
}
