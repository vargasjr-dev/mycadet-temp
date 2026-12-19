import { assistantSupports, whenAssistantVersionKnown } from "./utils";

// TODO(version): Set this to the first assistant release with hidden-send queue support.
export const MIN_VERSION = "0.10.4";

/**
 * Async gate for the notify send path: waits (bounded) for the assistant
 * version to hydrate, then reports whether the active assistant handles
 * hidden sends end-to-end (including the queued path).
 */
export async function resolveSupportsChannelSetupCloseNotify(): Promise<boolean> {
  await whenAssistantVersionKnown();
  return assistantSupports(MIN_VERSION);
}
