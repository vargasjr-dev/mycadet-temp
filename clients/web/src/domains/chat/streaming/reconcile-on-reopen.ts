import { captureError } from "@/lib/error-reporting/capture-error";

import { useWorkflowStore } from "@/domains/chat/workflow-store";
import { useStreamStore } from "@/domains/chat/stream-store";
import {
  recordDiagnostic,
  recordLifecycleDiagnostic,
  resolvePlatformTag,
} from "@/lib/diagnostics";
import type { BusEventPayload } from "@/lib/event-bus";
import type { ReconcileActiveConversationResult } from "@/domains/chat/hooks/use-message-reconciliation";

// Derived from the bus payload so this handler can't drift from the
// canonical `sse.opened` cause union in `event-bus.ts`.
type SseOpenedCause = BusEventPayload<"sse.opened">["cause"];

export interface ReconcileOnReopenDeps {
  /** Assistant ID the bus is dispatching for; events for other assistants are ignored. */
  assistantId: string;
  /** Active conversation key; included in every diagnostic. */
  conversationId: string;
  /** Reconcile the active conversation against the server transcript. */
  reconcileActive: () => Promise<ReconcileActiveConversationResult>;
  /** Start the reconciliation loop on a given epoch. */
  startReconciliationLoop: (epoch: number) => void;
}

export interface ReconcileOnReopen {
  handleSseOpened(payload: {
    assistantId: string;
    cause: SseOpenedCause;
  }): void;
}

export function createReconcileOnReopen(
  deps: ReconcileOnReopenDeps,
): ReconcileOnReopen {
  const { assistantId, conversationId } = deps;
  return {
    handleSseOpened({ assistantId: openedFor, cause }) {
      if (openedFor !== assistantId) {
        return;
      }
      const epoch = useStreamStore.getState().bumpEpoch();
      recordLifecycleDiagnostic("sse_stream_opened", {
        assistantId,
        conversationId,
        epoch,
        cause,
      });
      if (cause === "fresh" || cause === "anchor") {
        return;
      }
      // A daemon restart can interrupt a workflow without emitting a final event.
      void useWorkflowStore.getState().reconcileActiveRuns(assistantId);
      if (cause === "watchdog" || cause === "error") {
        void runTransportRecoveryReconcile(deps, epoch, cause);
        return;
      }
      void deps.reconcileActive().catch((err) => {
        recordDiagnostic("sse_post_reconnect_reconcile_failed", {
          assistantId,
          conversationId,
          epoch,
          cause,
          message: err instanceof Error ? err.message : String(err),
        });
        captureError(err, {
          context: "sse_resume_reconcile",
          level: "warning",
          tags: { cause, platform: resolvePlatformTag() },
          extra: { assistantId, conversationId, epoch },
        });
      });
      deps.startReconciliationLoop(epoch);
    },
  };
}

async function runTransportRecoveryReconcile(
  deps: ReconcileOnReopenDeps,
  epoch: number,
  cause: "watchdog" | "error",
): Promise<void> {
  const { assistantId, conversationId } = deps;
  recordLifecycleDiagnostic("sse_stream_reconnect", {
    assistantId,
    conversationId,
    epoch,
    cause,
  });
  const startedAt = Date.now();
  let reconcileResult: ReconcileActiveConversationResult;
  try {
    reconcileResult = await deps.reconcileActive();
  } catch (err) {
    recordDiagnostic("sse_post_reconnect_reconcile_failed", {
      assistantId,
      conversationId,
      epoch,
      cause,
      message: err instanceof Error ? err.message : String(err),
    });
    captureError(err, {
      context: "sse_transport_recovery",
      level: "warning",
      tags: { cause, platform: resolvePlatformTag() },
      extra: { assistantId, conversationId, epoch },
    });
    const currentEpoch = useStreamStore.getState().streamEpoch;
    if (epoch === currentEpoch) {
      deps.startReconciliationLoop(epoch);
    }
    return;
  }

  const currentEpoch = useStreamStore.getState().streamEpoch;
  if (epoch !== currentEpoch) {
    recordDiagnostic("sse_post_reconnect_stale", {
      assistantId,
      conversationId,
      epoch,
      currentEpoch,
      cause,
    });
    return;
  }
  deps.startReconciliationLoop(epoch);
  if (cause !== "watchdog") {
    return;
  }
  recordWatchdogRescue(
    assistantId,
    conversationId,
    epoch,
    startedAt,
    reconcileResult,
  );
}

function recordWatchdogRescue(
  assistantId: string,
  conversationId: string,
  epoch: number,
  startedAt: number,
  reconcileResult: ReconcileActiveConversationResult,
): void {
  const latencyMs = Date.now() - startedAt;
  recordDiagnostic("sse_post_watchdog_reconcile_result", {
    assistantId,
    conversationId,
    epoch,
    latencyMs,
    changed: reconcileResult.changed,
    messagesAdded: reconcileResult.messagesAdded,
    assistantProgress: reconcileResult.assistantProgress,
  });
}
