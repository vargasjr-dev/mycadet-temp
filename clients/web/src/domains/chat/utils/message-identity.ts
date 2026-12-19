import type { DisplayMessage } from "@/domains/chat/types/types";

export type MessageIdentity = {
  id?: string;
  mergedMessageIds?: string[];
};

/** All distinct, non-empty ids a message can be matched by. */
export function messageIdentityKeys(message: MessageIdentity): string[] {
  return [
    ...new Set(
      [message.id, ...(message.mergedMessageIds ?? [])].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
}

/**
 * All ids a row can be matched on, including the client nonce. An optimistic
 * row and the server echo of it correlate on `clientMessageId`, not on a shared
 * server `id`, so transcript overlay and the live-turn→history handoff must
 * consider the nonce on top of the server-id keys.
 */
export function messageMatchKeys(message: DisplayMessage): string[] {
  const keys = messageIdentityKeys(message);
  if (message.clientMessageId && !keys.includes(message.clientMessageId)) {
    return [...keys, message.clientMessageId];
  }
  return keys;
}

/** Whether a message matches a server id, merged id, or client nonce. */
export function messageMatchesKey(
  message: DisplayMessage,
  key: string,
): boolean {
  return (
    message.id === key ||
    message.clientMessageId === key ||
    (message.mergedMessageIds?.includes(key) ?? false)
  );
}
