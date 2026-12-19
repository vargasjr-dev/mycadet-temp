import { t } from "@/i18n";
import { captureError } from "@/lib/error-reporting/capture-error";

import { useChatSessionStore } from "@/domains/chat/chat-session-store";
import { patchTranscriptMessages } from "@/domains/chat/transcript/patch-transcript-messages";
import { useStreamStore } from "@/domains/chat/stream-store";
import { useTurnStore } from "@/domains/chat/turn-store";
import { completeSubmittedSurface } from "@/domains/chat/utils/send-message-utils";
import { submitSurfaceAction } from "@/domains/chat/api/surfaces";
import { guardianDecisionTone } from "@/domains/chat/completion-tone";
import type { DisplayMessage } from "@/domains/chat/types/types";

const DECISION_REASON_LABELS: Record<string, string> = {
  already_resolved: "Already resolved",
  expired: "Request expired",
  identity_mismatch: "Not authorized",
  not_found: "Request not found",
  request_misconfigured: "Couldn't be processed",
  invalid_action: "Not applied",
  resolver_failed: "Action failed",
};

function formatDecisionReason(reason?: string): string {
  if (!reason) {
    return "Not applied";
  }
  return DECISION_REASON_LABELS[reason] ?? "Not applied";
}

/**
 * Submit a user action on a rendered surface (e.g. form submit, button click).
 * Validates the surface exists, sends the action to the daemon, marks the
 * surface as submitted locally, and signals the turn store to expect a reply.
 */
export async function handleSurfaceAction(
  surfaceId: string,
  actionId: string,
  data?: Record<string, unknown>,
): Promise<void> {
  const ctx = useStreamStore.getState().streamContext;
  if (!ctx) {
    useChatSessionStore
      .getState()
      .setError({ message: t("chat:promptSubmission.noActiveSession") });
    return;
  }

  let result: Awaited<ReturnType<typeof submitSurfaceAction>>;
  try {
    result = await submitSurfaceAction(
      ctx.assistantId,
      surfaceId,
      actionId,
      data,
    );
  } catch (err) {
    captureError(err, { context: "submit_surface_action" });
    useChatSessionStore
      .getState()
      .setError({ message: t("chat:surfaceActions.submitFailed") });
    return;
  }

  if (!result.ok) {
    useChatSessionStore
      .getState()
      .setError({ message: t("chat:surfaceActions.submitFailed") });
    return;
  }

  const isGuardianDecision = typeof result.applied === "boolean";
  if (!isGuardianDecision) {
    useTurnStore.getState().requestSend();
  }

  const completionText =
    isGuardianDecision && result.applied === false
      ? formatDecisionReason(result.reason)
      : result.replyText;

  patchTranscriptMessages((prev: DisplayMessage[]) =>
    completeSubmittedSurface(prev, surfaceId, actionId, completionText, {
      ...(isGuardianDecision
        ? { tone: guardianDecisionTone(actionId, result) }
        : {}),
    }),
  );
}
