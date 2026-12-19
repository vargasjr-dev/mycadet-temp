/**
 * SSE stream transport for real-time assistant events.
 *
 * Opens an EventSource-style connection to the daemon's events endpoint,
 * automatically reconnects with exponential backoff, and delegates idle
 * detection to {@link createStreamWatchdog} to catch silently stalled
 * connections (notably on iOS WKWebView).
 */

import { client } from "@/generated/gateway/client.gen";
import type { AssistantEventEnvelope } from "@mycadet/assistant-api";
import { parseAssistantEvent } from "@/lib/streaming/event-parser";
import { normalizeSSEPayload } from "@/lib/streaming/sse-payload";
import { toError } from "@/utils/to-error";

import { getReconnectCursor } from "@/lib/streaming/reconnect-cursor";
import { getClientRegistrationHeaders } from "@/lib/client-identity";
import {
  type SseClientEndReason,
  endSseClient,
  markClientEstablished,
  pushSseEvent,
  recordSseTraffic,
  registerSseClient,
} from "@/lib/streaming/stream-debug";
import { createStreamWatchdog } from "@/lib/streaming/stream-watchdog";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface EventStream {
  /** Cancel the stream. Safe to call multiple times. */
  cancel: () => void;
}

/**
 * Why the previous connection attempt was torn down. `"error"` covers
 * the SDK surfacing a fetch failure or the iterator ending; `"watchdog"`
 * means the client-side idle timer fired because no SSE traffic
 * (events or heartbeat comments) arrived within the configured window.
 * Threaded through to {@link EventStreamOptions.onReconnect} so
 * callers can distinguish silent-stall recoveries from ordinary
 * transport errors when recording telemetry.
 */
export type StreamReconnectCause = "error" | "watchdog";

export interface EventStreamOptions {
  /**
   * Called after the SSE transport successfully reconnects. The events
   * endpoint is live-only, so callers should use this hook to reconcile
   * authoritative conversation history for messages emitted while
   * offline. The `cause` argument indicates whether the previous attempt
   * ended via a transport error or because the idle watchdog fired.
   */
  onReconnect?: (cause: StreamReconnectCause) => void | Promise<void>;
  onStreamOpen?: () => void;
  onStreamClose?: () => void;
  /**
   * Maximum interval, in milliseconds, with no SSE traffic from the
   * server (events OR heartbeat comments) before the client treats the
   * stream as silently stalled and force-reconnects.
   *
   * The fetch promise on iOS WKWebView (Capacitor) and some intermediate
   * proxies can hold a streaming connection open at the network layer
   * while no bytes flow through, with no error surfaced to JavaScript.
   * Without a client-side liveness check, the stream sits forever
   * waiting on the next byte. Defaults to {@link STREAM_IDLE_TIMEOUT_MS}.
   * Mainly exposed for tests.
   */
  idleTimeoutMs?: number;
  /**
   * Base delay, in milliseconds, used by the exponential-backoff
   * scheduler before the next reconnect attempt after a stream drop or
   * a watchdog-driven stall. Mainly exposed for tests.
   */
  reconnectBaseDelayMs?: number;
  getActiveTurnSending?: () => boolean;
}

// ---------------------------------------------------------------------------
// SSE stream transport
// ---------------------------------------------------------------------------

const STREAM_RECONNECT_BASE_DELAY_MS = 2000;
const STREAM_MAX_RECONNECT_ATTEMPTS = 5;
const STREAM_MAX_RECONNECT_DELAY_MS = 30_000;
// Idle watchdog: if no SSE traffic (events OR heartbeat comments) is
// received within this window, treat the stream as silently stalled
// and force-reconnect. The daemon emits a heartbeat comment every 7 s
// (DEFAULT_HEARTBEAT_INTERVAL_MS in events-routes.ts); in managed mode
// vembda injects additional keepalives every 10 s. This value must
// comfortably exceed both intervals to avoid false positives on a
// healthy connection that is idle between user turns.
const STREAM_IDLE_TIMEOUT_MS = 45_000;
// Query param carrying the resumable-stream reconnect cursor: the
// highest global event seq the client has already applied. The daemon
// replays every buffered event with seq > cursor on this one unfiltered
// stream. Must match the `lastSeenSeq` param parsed by
// assistant/src/runtime/routes/events-routes.ts.
const LAST_SEEN_SEQ_WIRE_FIELD = "lastSeenSeq";

function buildEventsQuery(): Record<string, string> {
  const query: Record<string, string> = {};
  const cursor = getReconnectCursor();
  if (cursor !== null) {
    query[LAST_SEEN_SEQ_WIRE_FIELD] = String(cursor);
  }
  return query;
}

export function subscribeEvents(
  assistantId: string,
  onEvent: (envelope: AssistantEventEnvelope) => void,
  onError: (err: Error) => void,
  options: EventStreamOptions = {},
): EventStream {
  const idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const reconnectBaseDelayMs =
    options.reconnectBaseDelayMs ?? STREAM_RECONNECT_BASE_DELAY_MS;

  let cancelled = false;
  let reconnectCount = 0;
  // Each connect() attempt owns its own AbortController so the
  // idle-watchdog can interrupt a single attempt without poisoning
  // subsequent reconnects (sharing one controller across attempts
  // would leave its `aborted` signal latched after the first stall).
  // The top-level cancel() targets whichever attempt is currently
  // active.
  let activeAbortController: AbortController | null = null;

  const watchdog = createStreamWatchdog({
    idleTimeoutMs,
    assistantId,
    getActiveTurnSending: options.getActiveTurnSending,
  });

  const cancel = () => {
    cancelled = true;
    watchdog.clear();
    activeAbortController?.abort();
  };

  const reconnect = async (): Promise<boolean> => {
    if (cancelled || reconnectCount >= STREAM_MAX_RECONNECT_ATTEMPTS) {
      return false;
    }
    reconnectCount++;
    const delay = Math.min(
      reconnectBaseDelayMs * 2 ** (reconnectCount - 1),
      STREAM_MAX_RECONNECT_DELAY_MS,
    );
    await new Promise((r) => setTimeout(r, delay));
    if (cancelled) {
      return false;
    }
    await connect(true);
    return true;
  };

  const connect = async (isReconnect = false) => {
    if (cancelled) {
      return;
    }
    const abortController = new AbortController();
    activeAbortController = abortController;
    const sseDebugClientId = registerSseClient(abortController.signal);
    // Reset per-attempt liveness counters so each watchdog fire
    // reports state for ITS attempt, not for the entire subscribe
    // lifetime.
    watchdog.resetCounters();
    let streamError: Error | null = null;
    // Tracks whether this attempt ever received a frame. Gates the open /
    // close signals so liveness is mirrored off real traffic, and so a
    // never-established attempt never emits a spurious close.
    let streamOpened = false;
    try {
      const query = buildEventsQuery();
      const { stream } = await client.sse.get<Record<string, unknown> | string>(
        {
          url: "/v1/assistants/{assistant_id}/events/",
          path: { assistant_id: assistantId },
          ...(Object.keys(query).length > 0 ? { query } : {}),
          headers: {
            Accept: "text/event-stream, application/json",
            ...getClientRegistrationHeaders(),
          },
          signal: abortController.signal,
          sseMaxRetryAttempts: 0,
          onSseError: (error) => {
            streamError = toError(error, "Stream disconnected");
          },
          onSseEvent: (event) => {
            if (!cancelled && !streamOpened) {
              streamOpened = true;
              options.onStreamOpen?.();
            }
            const isData =
              typeof (event as { data?: unknown }).data !== "undefined";
            if (isData) {
              markClientEstablished(sseDebugClientId);
            }
            recordSseTraffic(sseDebugClientId, isData);
            watchdog.recordTraffic(isData);
            if (!cancelled) {
              watchdog.arm(abortController, reconnectCount);
            }
          },
        },
      );

      if (isReconnect && !cancelled) {
        const cause: StreamReconnectCause =
          watchdog.consumeLastAbortCause() ?? "error";
        try {
          await options.onReconnect?.(cause);
        } catch {
          // Callback errors should not trigger stream reconnect.
        }
      }

      if (!cancelled) {
        watchdog.arm(abortController, reconnectCount);
      }

      let receivedEvent = false;

      try {
        for await (const payload of stream) {
          if (cancelled) {
            return;
          }
          // Defensive double-reset on yielded data events. onSseEvent
          // has already covered this chunk, but resetting again here
          // wires the watchdog independently of the SDK's internal
          // callback ordering.
          watchdog.arm(abortController, reconnectCount);

          const data = normalizeSSEPayload(payload);
          if (!data) {
            continue;
          }

          if (!receivedEvent) {
            receivedEvent = true;
            reconnectCount = 0;
          }

          const envelope = parseAssistantEvent(data);

          pushSseEvent(sseDebugClientId, envelope);
          try {
            onEvent(envelope);
          } catch {
            // Callback errors should not trigger stream reconnect
          }
        }
      } finally {
        watchdog.clear();
        if (streamOpened) {
          options.onStreamClose?.();
        }
      }
      if (cancelled) {
        return;
      }
      if (streamError) {
        const reconnected = await reconnect();
        if (!reconnected) {
          onError(streamError);
        }
        return;
      }
      const reconnected = await reconnect();
      if (!reconnected) {
        onError(new Error("Stream ended unexpectedly"));
      }
    } catch (err) {
      if (cancelled) {
        return;
      }
      const reconnected = await reconnect();
      if (!reconnected) {
        onError(toError(err, "Stream connection failed"));
      }
    } finally {
      // Report the connection's end reason to the debug registry, which
      // retains it (with its final counters) for post-hoc diagnosis.
      // `cancelled` (consumer teardown) and the watchdog are the only
      // things that abort the signal, so a non-cancel abort is the
      // watchdog's idle-timeout fire.
      let endReason: SseClientEndReason;
      if (cancelled) {
        endReason = "cancelled";
      } else if (abortController.signal.aborted) {
        endReason = "watchdog";
      } else if (streamError) {
        endReason = "error";
      } else {
        endReason = "ended";
      }
      endSseClient(sseDebugClientId, endReason);
    }
  };

  connect().catch((err) => {
    if (!cancelled) {
      onError(toError(err, "Stream setup failed"));
    }
  });

  return { cancel };
}
