import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import {
  claimReply,
  pendingReplyTag,
  purgeExpiredReplies,
} from "../runtime/pending-replies.js";
import { existingConversationNonce } from "../runtime/reveal-nonce.js";
import { getLogger } from "../util/logger.js";
import { dispatchHostRequest } from "./dispatch.js";

const log = getLogger("host-requests");
// The event is only a wake. The request is authenticated and claimed in
// SQLite before touching the live turn or publishing anything to a device.
export function startHostRequests() {
  const shutdown = new AbortController();
  // An old copy of a SQLite request must not drive the device twice, even
  // if a writer restores its original encrypted prompt during the same turn.
  const claimed = new Map<string, number>();
  const cleanup = setInterval(() => {
    for (const [id, expiresAt] of claimed) {
      if (expiresAt <= Date.now()) {
        claimed.delete(id);
      }
    }
    try {
      purgeExpiredReplies();
    } catch (err) {
      log.warn({ err }, "Could not remove expired host replies");
    }
  }, 60_000);
  cleanup.unref();
  const subscription = assistantEventHub.subscribe({
    type: "process",
    callback(event) {
      if (
        event.message.type !== "sync_changed" ||
        !event.message.tags.includes(pendingReplyTag)
      ) {
        return;
      }
      if (claimed.has(event.id)) {
        return;
      }
      const request = claimReply(event.id, existingConversationNonce);
      if (!request) {
        return;
      }
      claimed.set(event.id, request.expiresAt);
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, shutdown.signal]);
      const cancel = () => {
        controller.abort();
        request.drop();
      };
      const timer = setInterval(() => {
        try {
          if (!request.active()) {
            cancel();
          }
        } catch {
          controller.abort();
        }
      }, 250);
      const done = () => clearInterval(timer);
      signal.addEventListener("abort", done, { once: true });
      void dispatchHostRequest(
        request.conversationId,
        request.kind,
        request.payload,
        signal,
      )
        .catch((error: unknown) => ({
          content:
            error instanceof Error ? error.message : "Host request failed.",
          isError: true,
        }))
        .then((result) => {
          if (signal.aborted) {
            request.drop();
          } else {
            request.finish(result);
          }
        })
        .catch((err) =>
          log.warn(
            { err, requestId: event.id },
            "Could not deliver host reply",
          ),
        )
        .finally(done);
    },
  });
  return () => {
    clearInterval(cleanup);
    subscription.dispose();
    shutdown.abort();
  };
}
