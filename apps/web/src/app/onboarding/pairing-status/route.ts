import { pairingStatus } from "../paired-phones";

export async function GET(request: Request): Promise<Response> {
  const { authService, companionPresence } = await (await import("@/runtime")).getRuntime();
  return pairingStatus(request, authService, companionPresence);
}
