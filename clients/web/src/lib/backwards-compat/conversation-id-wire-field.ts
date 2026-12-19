import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";
import { compareParsed, parseSemver } from "@/utils/semver";

const MIN_VERSION = "0.8.6";

export type ConversationIdWireField = "conversationId" | "conversationKey";

/**
 * Picks the conversation-id wire field for the currently-active
 * assistant.
 *
 * - Returns `"conversationKey"` when the assistant version is unknown
 *   (identity not yet hydrated) or unparseable. Old daemons silently
 *   ignore `conversationId`, so falling back to the legacy field is
 *   strictly safer than guessing.
 * - Pre-release suffixes on the patch version are ignored:
 *   `0.8.6-rc.1` counts as `0.8.6`. Testers on RCs get the new path
 *   the moment the patch version bumps.
 */
export function pickConversationIdWireField(): ConversationIdWireField {
  const version = useAssistantIdentityStore.getState().version;
  if (!version) {
    return "conversationKey";
  }
  const parsed = parseSemver(version);
  const min = parseSemver(MIN_VERSION);
  if (!parsed || !min) {
    return "conversationKey";
  }
  return compareParsed({ ...parsed, pre: null }, min) >= 0
    ? "conversationId"
    : "conversationKey";
}
