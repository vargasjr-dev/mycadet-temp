/**
 * Pure predicates over the `Conversation` type.
 *
 * These are used cross-domain (chat, conversations, logs, settings)
 * to classify conversations for UI gating and action availability.
 */

import type { Conversation } from "@/types/conversation-types";

/**
 * True when a `groupId` refers to a non-system (custom) group.
 * System groups use a `"system:"` prefix (e.g. `"system:pinned"`).
 */
export function isCustomGroupId(
  groupId: string | undefined,
): groupId is string {
  return !!groupId && !groupId.startsWith("system:");
}

/**
 * True when a conversation is pinned, via either the modern `isPinned`
 * boolean or the legacy `groupId === "system:pinned"` marker. Some
 * conversations (especially older ones) only carry the legacy marker,
 * so checking `isPinned` alone misses them and shows the wrong
 * Pin/Unpin label in the actions menu.
 */
export function isConversationPinned(conversation: Conversation): boolean {
  return (
    conversation.isPinned === true || conversation.groupId === "system:pinned"
  );
}

export function isBackgroundConversation(
  conversation: Pick<
    Conversation,
    "surfacedAt" | "conversationType" | "groupId"
  >,
): boolean {
  if (conversation.surfacedAt != null) {
    return false;
  }
  return (
    conversation.conversationType === "background" ||
    conversation.conversationType === "scheduled" ||
    conversation.groupId === "system:background" ||
    conversation.groupId === "system:scheduled"
  );
}

export function isScheduledConversation(conversation: Conversation): boolean {
  return (
    conversation.conversationType === "scheduled" ||
    conversation.groupId === "system:scheduled"
  );
}

export function canMarkUnread(conversation: Conversation): boolean {
  return (
    !conversation.hasUnseenLatestAssistantMessage &&
    !isBackgroundConversation(conversation) &&
    conversation.conversationId != null &&
    conversation.latestAssistantMessageAt != null
  );
}

export function canMarkRead(conversation: Conversation): boolean {
  return (
    conversation.hasUnseenLatestAssistantMessage === true &&
    !isBackgroundConversation(conversation) &&
    conversation.conversationId != null
  );
}

export function contributesToUnreadCount(conversation: Conversation): boolean {
  return (
    conversation.hasUnseenLatestAssistantMessage === true &&
    !isBackgroundConversation(conversation) &&
    conversation.archivedAt == null
  );
}

/**
 * Count the conversations in `conversations` that contribute to unread
 * counters.
 *
 * **Only as complete as the list it is given.** It is the fallback for
 * assistants that do not serve `GET /v1/conversations/unread-count`, and it
 * is correct only while the client holds every conversation. Once the list
 * loads progressively, a partial list yields an under-count, so this must not
 * become the primary source for any surface.
 */
export function countUnreadConversationsInList(
  conversations: readonly Conversation[],
): number {
  return conversations.reduce(
    (total, conversation) =>
      contributesToUnreadCount(conversation) ? total + 1 : total,
    0,
  );
}
