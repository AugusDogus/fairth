import { Suspense } from "react";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { OwnerError } from "@/components/owner-error";
import { OwnerShell } from "@/components/owner-shell";
import { Button } from "@/components/ui/button";
import { AndroidPanel, SetupDetails, androidReady, type OnboardingResult } from "./android-status";
import { PairAnotherPhone } from "./pair-another-phone";
import { PairCompanion } from "./pair-companion";

type OnboardingViewProps = Readonly<{
  androidViewerUrl: string;
  error: string | undefined;
  /** Session ids of the phones that have paired. */
  pairedPhones: readonly string[];
  /** Checking Android takes seconds, so only the parts that need this wait for it. It must not reject. */
  status: Promise<OnboardingResult>;
}>;

function SetupHeading({ description, title }: Readonly<{ description: string; title: string }>) {
  return (
    <header className="pb-7 sm:pb-8">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">{description}</p>
    </header>
  );
}

const unfinishedHeading = <SetupHeading description="Pair your phone, then finish Android and Google Photos setup." title="Finish setup" />;

async function PairedHeading({ status }: Readonly<{ status: Promise<OnboardingResult> }>) {
  return androidReady(await status)
    ? <SetupHeading description="Your phone and Google Photos are connected." title="Fairth is ready" />
    : unfinishedHeading;
}

function CheckingAndroid() {
  return (
    <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground" role="status">
      <RefreshCwIcon className="size-4 animate-spin" aria-hidden="true" />
      Checking Android
    </p>
  );
}

export function OnboardingView({ androidViewerUrl, error, pairedPhones, status }: OnboardingViewProps) {
  const companionReady = pairedPhones.length > 0;
  return (
    <OwnerShell description="" heading="hidden" title="Setup" width="wide">
      <div className="grid items-start gap-6 pt-7 sm:pt-9 md:grid-cols-[minmax(0,1fr)_minmax(18rem,23rem)]">
        <div>
          {companionReady ? (
            <Suspense fallback={<SetupHeading description="Checking your phone and Google Photos." title="Setup" />}>
              <PairedHeading status={status} />
            </Suspense>
          ) : unfinishedHeading}
          <OwnerError message={error} />
          <section className="border-y border-border/70 py-5 sm:py-6">
            {companionReady ? (
              <Suspense fallback={<CheckingAndroid />}>
                <AndroidPanel androidViewerUrl={androidViewerUrl} autoConfigure={error === undefined} status={status} />
              </Suspense>
            ) : (
              <PairCompanion pairedPhones={pairedPhones} />
            )}
            <Suspense fallback={companionReady ? null : <CheckingAndroid />}>
              <SetupDetails companionReady={companionReady} status={status} />
            </Suspense>
            {companionReady ? <PairAnotherPhone pairedPhones={pairedPhones} /> : null}
          </section>
        </div>

        <section aria-labelledby="android-viewer-title" className="space-y-3 md:sticky md:top-6">
          <h2 id="android-viewer-title" className="sr-only">Android</h2>
          <div className="mx-auto w-full max-w-[23rem] overflow-hidden rounded-2xl border border-border/80 bg-black shadow-lg shadow-black/10">
            <iframe className="block aspect-[9/20] w-full bg-black" referrerPolicy="no-referrer" src={androidViewerUrl} title="Fairth Android viewer" />
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Live, interactive Android screen</p>
            <Button render={<a href={androidViewerUrl} rel="noreferrer" target="_blank" />} size="sm" variant="ghost">
              Open separately <ExternalLinkIcon data-icon="inline-end" aria-hidden="true" />
            </Button>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">This viewer provides full Android control and must remain limited to your LAN or tailnet.</p>
        </section>
      </div>
    </OwnerShell>
  );
}
