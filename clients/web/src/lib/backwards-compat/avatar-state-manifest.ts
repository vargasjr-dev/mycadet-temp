import {
  assistantSupports,
  useAssistantSupports,
  whenAssistantVersionKnown,
} from "./utils";

export const MIN_VERSION = "0.8.7";

/**
 * Returns `true` when the active assistant exposes the avatar state
 * manifest routes. Snapshot variant for non-hook contexts (request
 * builders, event handlers).
 *
 * Returns `false` while the identity store has no version yet, when the
 * version is unparseable, or when it falls below `MIN_VERSION`. Callers
 * must keep the legacy workspace-file path alive on the `false` branch.
 */
export function supportsAvatarStateManifest(): boolean {
  return assistantSupports(MIN_VERSION);
}

/**
 * Hook variant of {@link supportsAvatarStateManifest}: subscribes to the
 * identity store so consumers re-render (and re-fetch) when the active
 * assistant's version crosses `MIN_VERSION`.
 */
export function useSupportsAvatarStateManifest(): boolean {
  return useAssistantSupports(MIN_VERSION);
}

export async function resolveSupportsAvatarStateManifest(): Promise<boolean> {
  await whenAssistantVersionKnown();
  return supportsAvatarStateManifest();
}
