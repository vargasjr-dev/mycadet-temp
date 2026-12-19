const serverSeqByConversation = new Map<string, number>();

/**
 * Record the server seq advertised by `/messages` for a conversation.
 * A `null`/`undefined`/non-finite value clears any stored position so
 * consumers see "no honest position" rather than reusing a stale seq
 * from an earlier snapshot.
 */
export function recordServerSeq(
  conversationId: string,
  seq: number | null | undefined,
): void {
  if (typeof seq === "number" && Number.isFinite(seq)) {
    serverSeqByConversation.set(conversationId, seq);
    return;
  }
  serverSeqByConversation.delete(conversationId);
}

/**
 * The server seq last recorded for a conversation, or `null` when none
 * is known (never loaded, or the daemon reported no honest position).
 */
export function getServerSeq(conversationId: string): number | null {
  return serverSeqByConversation.get(conversationId) ?? null;
}

/** Reset state. Test-only. */
export function __resetServerSeqForTesting(): void {
  serverSeqByConversation.clear();
}
