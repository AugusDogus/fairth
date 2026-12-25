import type { AndroidOnboarding, AndroidStep } from "@fairth/android-rpc";
import { ArrowRightIcon, ChevronDownIcon, CircleAlertIcon, CircleCheckIcon, CircleXIcon, ExternalLinkIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SetupAction } from "./setup-action";

export type OnboardingResult = Readonly<{ ok: true; value: AndroidOnboarding }> | Readonly<{ ok: false; message: string }>;

function StepIcon({ state }: Readonly<{ state: AndroidStep["state"] }>) {
  if (state === "complete") return <CircleCheckIcon className="size-4 text-primary" aria-hidden="true" />;
  if (state === "action_required") return <CircleAlertIcon className="size-4 text-amber-500" aria-hidden="true" />;
  return <CircleXIcon className="size-4 text-destructive" aria-hidden="true" />;
}

function completedSteps(onboarding: AndroidOnboarding): number {
  return onboarding.steps.filter((step) => step.state === "complete").length;
}

function nextAction(onboarding: AndroidOnboarding) {
  return onboarding.steps.find((step) => step.state === "action_required");
}

export function androidReady(onboarding: OnboardingResult): boolean {
  return onboarding.ok && onboarding.value.steps.every((step) => step.state === "complete");
}

type StatusProps = Readonly<{ status: Promise<OnboardingResult> }>;

/** The main panel once a phone is paired. */
export async function AndroidPanel({ androidViewerUrl, autoConfigure, status }: StatusProps & Readonly<{ androidViewerUrl: string; autoConfigure: boolean }>) {
  const onboarding = await status;
  if (androidReady(onboarding)) {
    return (
      <div>
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <CircleCheckIcon className="size-4" aria-hidden="true" />
          </div>
          <div>
            <h2 className="font-semibold">Phone and Google Photos connected</h2>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">Automatic camera backup is ready.</p>
          </div>
        </div>
        <div className="mt-5 flex flex-col gap-3 sm:flex-row">
          <Button render={<a href="/devices" />} size="lg">
            Manage devices <ArrowRightIcon data-icon="inline-end" aria-hidden="true" />
          </Button>
          <Button render={<a href={androidViewerUrl} rel="noreferrer" target="_blank" />} size="lg" variant="outline">
            Open Android <ExternalLinkIcon data-icon="inline-end" aria-hidden="true" />
          </Button>
        </div>
      </div>
    );
  }
  const nextStep = onboarding.ok ? nextAction(onboarding.value) : undefined;
  return (
    <div>
      <div className="flex items-start gap-3">
        <CircleCheckIcon className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden="true" />
        <div className="flex-1">
          <h2 className="font-semibold">Phone paired</h2>
          {!onboarding.ok ? (
            <p className="mt-1 text-sm leading-6 text-destructive">Android is not reachable. Open Setup details for the error.</p>
          ) : !onboarding.value.automaticReady ? (
            <div className="mt-3">
              <p className="mb-3 text-sm leading-6 text-muted-foreground">Automatic Android setup needs another attempt.</p>
              <form action="/actions/android" method="post">
                <input name="action" type="hidden" value="reconcile_provisioning" />
                <Button type="submit" variant="outline">Retry Android setup</Button>
              </form>
            </div>
          ) : nextStep?.state === "action_required" ? (
            <div className="mt-3">
              <p className="text-sm font-medium">Next: {nextStep.label}</p>
              <p className="mt-1 text-sm leading-6 text-muted-foreground">{nextStep.detail}</p>
              <SetupAction action={nextStep.action} autoConfigure={autoConfigure} />
            </div>
          ) : (
            <p className="mt-1 text-sm leading-6 text-muted-foreground">Open Setup details to resolve the remaining Android check.</p>
          )}
        </div>
      </div>
    </div>
  );
}

export async function SetupDetails({ companionReady, status }: StatusProps & Readonly<{ companionReady: boolean }>) {
  const onboarding = await status;
  const nextStep = onboarding.ok ? nextAction(onboarding.value) : undefined;
  const completeCount = onboarding.ok ? completedSteps(onboarding.value) + (companionReady ? 1 : 0) : 0;
  const totalCount = onboarding.ok ? onboarding.value.steps.length + 1 : 1;
  return (
    <details className="group mt-5">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-2 text-sm font-medium text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
        <span>{completeCount} of {totalCount} setup checks complete</span>
        <ChevronDownIcon className="size-4 text-muted-foreground transition-transform duration-200 ease-out group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
      </summary>

      <div className="mt-2 border-t border-border/70 pt-2">
        <div className="space-y-4">
          {!onboarding.ok ? (
            <Alert variant="destructive">
              <CircleXIcon aria-hidden="true" />
              <AlertTitle>Android worker unavailable</AlertTitle>
              <AlertDescription>{onboarding.message}</AlertDescription>
            </Alert>
          ) : (
            <>
              {onboarding.value.automaticReady ? null : (
                <form action="/actions/android" method="post">
                  <input name="action" type="hidden" value="reconcile_provisioning" />
                  <Button type="submit" variant="outline">Retry automatic setup</Button>
                </form>
              )}
              <div className="divide-y divide-border/70">
                {onboarding.value.steps.map((step) => (
                  <div className="flex items-center gap-3 py-3" key={step.id}>
                    <span className="flex size-5 shrink-0 items-center justify-center"><StepIcon state={step.state} /></span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">{step.label}</p>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{step.detail}</p>
                    </div>
                    {step.state !== "action_required" || step.id === nextStep?.id ? null : (
                      <form action="/actions/android" method="post">
                        <input name="action" type="hidden" value={step.action} />
                        <Button size="sm" type="submit">{step.action === "configure_photos" ? "Configure Photos" : "Open Android"}</Button>
                      </form>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </details>
  );
}
