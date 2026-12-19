import {
  SSE_REPLAY_RING_AGE_LIMIT_MS,
  SSE_REPLAY_RING_COUNT_LIMIT,
} from "@mycadet/assistant-api";

import { useStreamStore } from "@/domains/chat/stream-store";
import { isConversationScopedStreamEvent } from "@/domains/chat/utils/chat";
import { recordDiagnostic } from "@/lib/diagnostics";
import {
  clearLocalSeq,
  getLocalSeq,
  getLocalSeqGeneration,
  recordLocalSeq,
  resetLocalSeqs,
} from "@/lib/streaming/local-seq";
import {
  advanceReconnectCursor,
  advanceSeqGeneration,
  getAbandonedGenerationCeiling,
  getReconnectCursor,
  getSeqGeneration,
  recordAbandonedGeneration,
  replaceReconnectCursor,
} from "@/lib/streaming/reconnect-cursor";
import type { AssistantEvent } from "@/types/event-types";

export interface ConsumableEnvelope {
  message: AssistantEvent;
  conversationId?: string;
  seq?: number;
}

export interface SseEventConsumerDeps {
  activeConversationIdRef: { current: string | null };
  /**
   * Dispatch the event into the chat domain's reducer.
   *
   * `envelopeConversationId` is the conversation the transport scoped the
   * event to, which is the only attribution an event carrying no conversation
   * of its own has.
   */
  handleStreamEvent: (
    event: AssistantEvent,
    epoch: number,
    envelopeConversationId: string | undefined,
  ) => void;
  /** Reconcile the active conversation when a seq gap is detected. */
  reconcileActive: () => Promise<unknown>;
  /**
   * Clock used to measure how long the connection has been quiet, for the
   * age dimension of benign-gap detection. Defaults to `Date.now`;
   * injectable so tests can drive the replay-ring age window
   * deterministically.
   */
  now?: () => number;
}

export interface SseEventConsumer {
  handleSseEvent(envelope: ConsumableEnvelope): void;
}

export function createSseEventConsumer(
  deps: SseEventConsumerDeps,
): SseEventConsumer {
  // Tracks in-flight gap reconciliation so we debounce rather than
  // firing O(N) reconcile calls while the first one is still pending.
  let reconcileInFlight = false;
  // Highest seq observed while a gap heal is pending. The cursor advance
  // is deferred until the heal resolves: on success it jumps here so the
  // same gap is not re-detected on every following event; on failure the
  // cursor stays pinned so the next event re-detects the gap and retries.
  let gapFrontier: number | null = null;
  // Timestamp of the last seq-carrying event delivered on this connection,
  // used as the age dimension of benign-gap detection: a quiet stretch
  // longer than the ring's age window means a gap could be unrecoverable
  // by replay. Zero until the first event so the cold-start seed below
  // never reads a stale value.
  let lastEventAtMs = 0;
  const now = deps.now ?? Date.now;

  return {
    handleSseEvent(envelope) {
      const event = envelope.message;
      const eventConversationId = envelope.conversationId;
      const eventSeq = envelope.seq;

      // Stage 1: connection-wide seq-gap detection. Runs on every
      // conversation-scoped event (any conversation) against the single
      // global cursor, before the active-conversation dispatch filter.
      let gapDeferred = false;
      if (eventSeq != null) {
        const nowMs = now();
        const stored = getReconnectCursor();
        if (stored === null) {
        } else if (eventSeq < stored) {
          recordDiagnostic("sse_seq_generation_reset", {
            conversationId: eventConversationId,
            stored,
            observed: eventSeq,
          });
          replaceReconnectCursor(eventSeq);
          // Remember the abandoned generation's ceiling and advance the seq
          // generation so the stale-frontier guard below can tell a
          // dead-generation anchor (recorded from a `/messages` snapshot that
          // raced this reset) from an ordinary large snapshot overlap. The
          // generation tag catches a stale anchor whose value sits BELOW the
          // ceiling (a multi-conversation daemon's per-conversation watermark);
          // the ceiling still catches one AT it (see the guard).
          recordAbandonedGeneration(stored);
          advanceSeqGeneration();
          resetLocalSeqs();
          gapDeferred = true;
          // Fire-and-forget: cursor is already replaced above (the old
          // seq space is meaningless after a restart). Swallow rejection
          // to prevent unhandled-promise warnings.
          deps.reconcileActive().catch(() => {});
        } else if (eventSeq > stored + 1) {
          const idleMs = nowMs - lastEventAtMs;
          const replayCouldHaveCovered =
            eventSeq - stored < SSE_REPLAY_RING_COUNT_LIMIT &&
            idleMs < SSE_REPLAY_RING_AGE_LIMIT_MS;
          if (replayCouldHaveCovered) {
            recordDiagnostic("sse_seq_gap_benign", {
              conversationId: eventConversationId,
              stored,
              observed: eventSeq,
              gap: eventSeq - stored,
              idleMs,
            });
          } else {
            // Out-of-ring gap: the seq delta exceeds the count bound, or the
            // connection was quiet longer than the ring's age window, so the
            // skipped events may have been evicted and the live suffix is
            // non-contiguous. Heal the hole with an authoritative reconcile
            // that reloads `/messages` and takes the server snapshot
            // wholesale.
            //
            // The cursor advance is deferred to the reconcile's outcome
            // (`gapDeferred` skips the post-dispatch advance below): on
            // success the cursor jumps to the live frontier so the same gap
            // is not re-detected on every following event; on failure it
            // stays pinned at `stored` so the next event re-detects the gap
            // and retries the heal instead of stranding the hole until the
            // next reconnect. A burst of gap events while one heal is in
            // flight is debounced to a single fetch and a single diagnostic,
            // and the deferred advance tracks the latest frontier seen.
            gapDeferred = true;
            gapFrontier = eventSeq;
            if (!reconcileInFlight) {
              recordDiagnostic("sse_seq_gap_detected", {
                conversationId: eventConversationId,
                stored,
                observed: eventSeq,
                gap: eventSeq - stored,
                idleMs,
              });
              reconcileInFlight = true;
              deps
                .reconcileActive()
                .then(() => {
                  if (gapFrontier != null) {
                    advanceReconnectCursor(gapFrontier);
                  }
                })
                .catch(() => {})
                .finally(() => {
                  gapFrontier = null;
                  reconcileInFlight = false;
                });
            }
          }
        }

        // Record connection liveness for the age dimension above. Updated
        // for every seq-carrying event (seeded, contiguous, reset, or gap)
        // so the next event's idle measurement reflects the true delivery
        // gap on this connection.
        lastEventAtMs = nowMs;
      }

      // Stage 2: dispatch filter. Global events pass through
      // unconditionally; conversation-scoped events need an exact match
      // against the active conversation. Conversationless `open_url`
      // directives are deliberately NOT special-cased here: this consumer
      // only mounts with an active persisted conversation, so they are
      // handled by the always-mounted `useOpenUrlDirectives` instead.
      if (!isConversationScopedStreamEvent(event)) {
        deps.handleStreamEvent(
          event,
          useStreamStore.getState().streamEpoch,
          eventConversationId,
        );
      } else if (
        eventConversationId !== undefined &&
        eventConversationId === deps.activeConversationIdRef.current
      ) {
        const localSeq = getLocalSeq(eventConversationId);
        const applyAndAdvance = () => {
          deps.handleStreamEvent(
            event,
            useStreamStore.getState().streamEpoch,
            eventConversationId,
          );
          // Advance the per-conversation frontier once the event is
          // applied so the snapshot/stream merge knows how far the
          // stream has carried this conversation, and so a later replay
          // of this seq is recognised as a no-op above. A live event's seq
          // is always in the current generation, so tag the frontier with it.
          // `recordLocalSeq` ignores a null/undefined seq itself.
          recordLocalSeq(eventConversationId, eventSeq, getSeqGeneration());
        };
        if (eventSeq != null && localSeq != null && eventSeq <= localSeq) {
          const seqDiagnostic = {
            conversationId: eventConversationId,
            eventType: event.type,
            eventSeq,
            localSeq,
          };
          const frontierGeneration = getLocalSeqGeneration(eventConversationId);
          const currentGeneration = getSeqGeneration();
          const abandonedCeiling = getAbandonedGenerationCeiling();
          const liveCursor = getReconnectCursor();
          const frontierFromDeadGeneration =
            (frontierGeneration != null &&
              frontierGeneration < currentGeneration) ||
            (abandonedCeiling != null &&
              liveCursor != null &&
              liveCursor < abandonedCeiling &&
              localSeq >= abandonedCeiling);
          if (frontierFromDeadGeneration) {
            recordDiagnostic("sse_local_seq_stale_generation", seqDiagnostic);
            clearLocalSeq(eventConversationId);
            applyAndAdvance();
          } else {
            recordDiagnostic("sse_event_seq_replayed", seqDiagnostic);
          }
        } else {
          applyAndAdvance();
        }
      } else {
        recordDiagnostic("sse_event_wrong_conversation_filtered", {
          eventConversationId,
          activeConversationId: deps.activeConversationIdRef.current,
          eventType: event.type,
          reason: eventConversationId === undefined ? "missing" : "mismatch",
        });
      }

      // Advance the global cursor AFTER dispatch so a thrown handler
      // does not advance the cursor past unapplied work. Skip when an
      // advance was deferred: the generation-reset path replaced the
      // cursor synchronously, and the seq-gap path advances only once its
      // authoritative reconcile resolves (so a failed heal leaves the
      // cursor pinned and the gap is retried). The cursor advances for
      // filtered-out (other-conversation) events too, so it stays
      // contiguous with the global counter for transport-level resume.
      if (eventSeq != null && !gapDeferred) {
        advanceReconnectCursor(eventSeq);
      }
    },
  };
}
