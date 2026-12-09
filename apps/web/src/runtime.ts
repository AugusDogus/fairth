import { createAuthService } from "./auth";
import { loadConfig } from "./config";
import { createUploadLinks } from "./mcp/upload-link";
import { createCompanionPresence } from "./presence";
import { createUploadStorage } from "./storage";

async function initializeRuntime() {
  const config = loadConfig();
  const storage = createUploadStorage(config);
  await storage.initialize();
  const authService = await createAuthService(config);
  const companionPresence = createCompanionPresence(config.authDataRoot);
  const uploadLinks = createUploadLinks(authService.derivedKey("mcp-upload-link/v1"));

  return {
    authService,
    config,
    companionPresence,
    storage,
    uploadLinks,
  };
}

let runtimePromise: ReturnType<typeof initializeRuntime> | undefined;

export function getRuntime(): ReturnType<typeof initializeRuntime> {
  runtimePromise ??= initializeRuntime();
  return runtimePromise;
}
