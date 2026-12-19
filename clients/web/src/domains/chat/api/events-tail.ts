import type { AssistantEventEnvelope } from "@mycadet/assistant-api";

import { eventsTailGet } from "@/generated/daemon/sdk.gen";
import { supportsEventsTail } from "@/lib/backwards-compat/events-tail";
import { recordDiagnostic } from "@/lib/diagnostics";
import { ingestReplayedEnvelopes } from "@/lib/streaming/stream-debug";

export async function ingestServerEventsTail(
  assistantId: string,
  conversationId: string,
  fromSeq: number | null,
): Promise<void> {
  if (fromSeq == null) {
    return;
  }
  if (!supportsEventsTail()) {
    return;
  }
  try {
    const { data, response } = await eventsTailGet({
      path: { assistant_id: assistantId },
      query: { conversationId, fromSeq: String(fromSeq) },
      throwOnError: false,
    });
    if (!response?.ok || !data) {
      recordDiagnostic("events_tail_fetch_failed", {
        conversationId,
        fromSeq,
        status: response?.status,
      });
      return;
    }
    if (!data.complete) {
      recordDiagnostic("events_tail_incomplete", { conversationId, fromSeq });
      return;
    }
    if (data.events.length > 0) {
      ingestReplayedEnvelopes(data.events as AssistantEventEnvelope[]);
    }
    recordDiagnostic("events_tail_ingested", {
      conversationId,
      fromSeq,
      count: data.events.length,
      frontier: data.frontier,
    });
  } catch (err) {
    recordDiagnostic("events_tail_fetch_failed", {
      conversationId,
      fromSeq,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
