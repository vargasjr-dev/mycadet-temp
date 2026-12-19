import { assistantSupports } from "./utils";

export const MIN_VERSION = "0.8.6";

/**
 * Returns `true` when the active assistant mints a conversation on
 * any `sourceChannel: "cadet"` send that arrives without a
 * `conversationId` or `conversationKey`.
 *
 * Reads the identity-store snapshot rather than subscribing via a hook
 * selector so it's safe to call from non-hook contexts (event handlers,
 * async ops like `postChatMessage`). React-render paths that should
 * re-render when the version flips must use `useAssistantSupports`
 * from `./utils.ts` directly.
 *
 * Returns `false` while the identity store has no version yet, when
 * the version is unparseable, or when it falls below `MIN_VERSION`.
 * Callers must keep the legacy draft-UUID flow alive on the `false`
 * branch.
 */
export function supportsServerMintedConversation(): boolean {
  return assistantSupports(MIN_VERSION);
}
