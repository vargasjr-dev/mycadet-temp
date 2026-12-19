interface LocalSeqEntry {
  /** Highest global seq applied for the conversation. */
  value: number;
  /**
   * The seq generation the `value` belongs to (see `reconnect-cursor.ts`): the
   * current generation for a live-stream apply, or the generation the
   * `/messages` request was ISSUED in for a snapshot anchor. The stale-frontier
   * guard in `sse-event-consumer` treats a frontier tagged with a generation
   * older than the current one as a dead-generation anchor regardless of its
   * value, which recovers a stale anchor sitting below the abandoned ceiling.
   */
  generation: number;
}

const localSeqByConversation = new Map<string, LocalSeqEntry>();

export function recordLocalSeq(
  conversationId: string,
  seq: number | null | undefined,
  generation: number,
): void {
  if (typeof seq !== "number" || !Number.isFinite(seq)) {
    return;
  }
  const current = localSeqByConversation.get(conversationId);
  if (current === undefined || seq > current.value) {
    localSeqByConversation.set(conversationId, { value: seq, generation });
  }
}

/**
 * The local seq last recorded for a conversation, or `null` when none is
 * known (never streamed to within this page session).
 */
export function getLocalSeq(conversationId: string): number | null {
  return localSeqByConversation.get(conversationId)?.value ?? null;
}

/**
 * The seq generation the conversation's current frontier value belongs to, or
 * `null` when no frontier is recorded. Read by the stale-frontier guard to
 * recognise a dead-generation anchor by construction (older generation).
 */
export function getLocalSeqGeneration(conversationId: string): number | null {
  return localSeqByConversation.get(conversationId)?.generation ?? null;
}

/**
 * Drop every recorded frontier. Called when connection-wide gap detection
 * observes a seq generation reset (the daemon's counter restarted below
 * the stored cursor): frontiers recorded against the old seq space sit
 * above every seq the new space issues, so keeping them would classify
 * all live events as already-applied replays.
 */
export function resetLocalSeqs(): void {
  localSeqByConversation.clear();
}

/**
 * Drop one conversation's frontier. Used when the frontier is discovered
 * to belong to a stale seq generation (see `sse-event-consumer`'s
 * stale-frontier guard) so the live event can apply and re-seed it.
 */
export function clearLocalSeq(conversationId: string): void {
  localSeqByConversation.delete(conversationId);
}

/** Reset state. Test-only. */
export function __resetLocalSeqForTesting(): void {
  resetLocalSeqs();
}
