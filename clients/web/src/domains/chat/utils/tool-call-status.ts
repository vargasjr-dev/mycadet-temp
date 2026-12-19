import type { ConversationMessageToolCall } from "@mycadet/assistant-api";

type ToolCallStateFields = Pick<
  ConversationMessageToolCall,
  "isError" | "result" | "completedAt"
>;

type ToolCallTimingFields = Pick<
  ConversationMessageToolCall,
  "previewStartedAt" | "startedAt"
>;

type ToolCallDecisionFields = Pick<
  ConversationMessageToolCall,
  "confirmationDecision"
>;

/**
 * A tool call that never ran because the guardian did not approve it: either
 * declined outright, or a confirmation prompt that expired unanswered. The two
 * are separate decisions but the same outcome, and no consumer has yet needed
 * to tell them apart.
 */
export function isToolCallDenied(tc: ToolCallDecisionFields): boolean {
  return (
    tc.confirmationDecision === "denied" ||
    tc.confirmationDecision === "timed_out"
  );
}

export function perceivedStartedAt(
  tc: ToolCallTimingFields,
): number | undefined {
  return tc.previewStartedAt ?? tc.startedAt ?? undefined;
}

export function isToolCallRunning(tc: ToolCallStateFields): boolean {
  return !tc.isError && tc.result === undefined && tc.completedAt == null;
}

/** A tool call that has finished without erroring. */
export function isToolCallCompleted(tc: ToolCallStateFields): boolean {
  return !tc.isError && !isToolCallRunning(tc);
}

/**
 * Terminal-state precedence for reconciling two copies of the same tool call:
 * `error` (2) outranks `completed` (1) outranks `running` (0). Used to keep the
 * more-final copy during merge and to upgrade monotonically during reconcile
 * (never downgrade `completed`/`error` back to `running`).
 */
export function toolCallRank(tc: ToolCallStateFields): number {
  if (tc.isError) {
    return 2;
  }
  if (isToolCallRunning(tc)) {
    return 0;
  }
  return 1;
}
