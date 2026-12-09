import { initTRPC } from "@trpc/server";
import { z } from "zod";

export const AndroidActionSchema = z.enum(["open_google_account", "configure_photos"]);
export type AndroidAction = z.infer<typeof AndroidActionSchema>;

const stepBase = z.object({
  id: z.enum(["android", "gapps", "magisk", "lsposed", "pixelmask", "google_account", "photos"]),
  label: z.string(),
  detail: z.string(),
});

export const AndroidStepSchema = z.discriminatedUnion("state", [
  stepBase.extend({ state: z.literal("complete") }),
  stepBase.extend({ state: z.literal("blocked") }),
  stepBase.extend({ state: z.literal("action_required"), action: AndroidActionSchema }),
]);
export type AndroidStep = z.infer<typeof AndroidStepSchema>;

export const AndroidOnboardingSchema = z.object({
  automaticReady: z.boolean(),
  googleAccountReady: z.boolean(),
  steps: z.array(AndroidStepSchema),
});
export type AndroidOnboarding = z.infer<typeof AndroidOnboardingSchema>;

export const AndroidOperationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);
export type AndroidOperationResult = z.infer<typeof AndroidOperationResultSchema>;

export const GooglePhotosProgressSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("needs_setup"), detail: z.string() }),
  z.object({ state: z.literal("idle"), detail: z.string() }),
  z.object({
    state: z.literal("uploading"),
    detail: z.string(),
    completed: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative().optional(),
    remaining: z.number().int().nonnegative().optional(),
  }),
  z.object({ state: z.literal("blocked"), detail: z.string() }),
]);
export type GooglePhotosProgress = z.infer<typeof GooglePhotosProgressSchema>;

export const ImportProgressSchema = z.object({
  pending: z.number().int().nonnegative(),
  imported: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  duplicate: z.number().int().nonnegative(),
});
export type ImportProgress = z.infer<typeof ImportProgressSchema>;

export const AndroidPipelineProgressSchema = z.object({
  imports: ImportProgressSchema,
  googlePhotos: GooglePhotosProgressSchema,
});
export type AndroidPipelineProgress = z.infer<typeof AndroidPipelineProgressSchema>;

export const ImportStatusSchema = z.enum(["pending", "imported", "failed", "duplicate"]);
export type ImportStatus = z.infer<typeof ImportStatusSchema>;

export const ImportListInputSchema = z.object({
  status: ImportStatusSchema.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
export type ImportListInput = z.infer<typeof ImportListInputSchema>;

export const ImportEntrySchema = z.object({
  sha256: z.string(),
  filename: z.string(),
  status: ImportStatusSchema,
  attempts: z.number().int().nonnegative(),
  error: z.string().optional(),
  importedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  nextAttemptAt: z.string().optional(),
});
export type ImportEntry = z.infer<typeof ImportEntrySchema>;

export const ImportListPageSchema = z.object({
  imports: z.array(ImportEntrySchema),
  nextCursor: z.string().optional(),
});
export type ImportListPage = z.infer<typeof ImportListPageSchema>;

export const RetryFailedImportsInputSchema = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() });
export const RetryFailedImportsResultSchema = z.object({ retrying: z.number().int().nonnegative() });

export type AndroidController = Readonly<{
  onboarding: () => Promise<AndroidOnboarding>;
  openGoogleAccount: () => Promise<AndroidOperationResult>;
  configurePhotos: () => Promise<AndroidOperationResult>;
  reconcileProvisioning: () => Promise<AndroidOperationResult>;
  progress: () => Promise<AndroidPipelineProgress>;
  listImports: (input: ImportListInput) => Promise<ImportListPage>;
  retryFailedImports: (sha256?: string) => Promise<z.infer<typeof RetryFailedImportsResultSchema>>;
}>;

export type AndroidRpcContext = Readonly<{ android: AndroidController }>;

const t = initTRPC.context<AndroidRpcContext>().create();

export const androidRpcRouter = t.router({
  status: t.procedure.output(AndroidOnboardingSchema).query(({ ctx }) => ctx.android.onboarding()),
  openGoogleAccount: t.procedure.output(AndroidOperationResultSchema).mutation(({ ctx }) => ctx.android.openGoogleAccount()),
  configurePhotos: t.procedure.output(AndroidOperationResultSchema).mutation(({ ctx }) => ctx.android.configurePhotos()),
  reconcileProvisioning: t.procedure.output(AndroidOperationResultSchema).mutation(({ ctx }) => ctx.android.reconcileProvisioning()),
  progress: t.procedure.output(AndroidPipelineProgressSchema).query(({ ctx }) => ctx.android.progress()),
  listImports: t.procedure.input(ImportListInputSchema).output(ImportListPageSchema).query(({ ctx, input }) => ctx.android.listImports(input)),
  retryFailedImports: t.procedure
    .input(RetryFailedImportsInputSchema)
    .output(RetryFailedImportsResultSchema)
    .mutation(({ ctx, input }) => ctx.android.retryFailedImports(input.sha256)),
});

export type AndroidRpcRouter = typeof androidRpcRouter;
