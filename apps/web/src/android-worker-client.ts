import type { AndroidRpcRouter } from "@fairth/android-rpc";
import type { AndroidApi } from "./mcp/server";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { Config } from "./config";

export function createAndroidWorkerClient(config: Config) {
  return createTRPCClient<AndroidRpcRouter>({
    links: [httpBatchLink({ url: `${config.androidWorkerUrl}/trpc` })],
  });
}

/** The worker's procedures as plain async functions, the shape MCP tools depend on. */
export function createAndroidApi(config: Config): AndroidApi {
  const client = createAndroidWorkerClient(config);
  return {
    status: () => client.status.query(),
    progress: () => client.progress.query(),
    openGoogleAccount: () => client.openGoogleAccount.mutate(),
    configurePhotos: () => client.configurePhotos.mutate(),
    reconcileProvisioning: () => client.reconcileProvisioning.mutate(),
    listImports: (input) => client.listImports.query(input),
    retryFailedImports: (sha256) => client.retryFailedImports.mutate(sha256 === undefined ? {} : { sha256 }),
  };
}
