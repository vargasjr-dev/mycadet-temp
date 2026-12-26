import {
  stampTurnOutcome,
  type TurnFailure,
} from "../../persistence/turn-outcome.js";
import { useCompletedMigrations } from "./completed-migrations.js";
import { appendHistoryRow } from "./conversation-history.js";
import { useConversationRegistry } from "./conversation-registry.js";
export function useMessageTurns() {
  useCompletedMigrations();
  const registry = useConversationRegistry();
  return function registerJob(
    id: string,
    onTurn: (
      id: string,
      content: string,
      options: Record<string, unknown>,
    ) => Promise<{ messageId: string; turnFailure?: TurnFailure }>,
  ) {
    let skipIndexing: boolean | undefined;
    const resident = registry.register(id, {
      abortScheduledRun: () => {},
      snapshotQueuedMessages: () => [],
      isProcessing: () => false,
      messages: [],
      setChannelCapabilities: () => {},
      skillProjectionState: new Map(),
      usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
      ensureActorScopedHistory: async () => {},
      persistUserMessage: async (opts) => {
        skipIndexing = opts.skipIndexing;
        return { id: crypto.randomUUID(), deduplicated: false };
      },
      runAgentLoop: async (content, messageId, opts) => {
        const options = {
          ...opts,
          trustContext: resident.trustContext,
          allowedTools: resident.subagentAllowedTools
            ? [...resident.subagentAllowedTools]
            : undefined,
          toolGateMode: resident.subagentToolGateMode,
          skipIndexing,
        };

        const { turnFailure } = await onTurn(id, content, options);
        if (turnFailure) {
          appendHistoryRow(id, 0, { id: messageId, role: "user", content });
          stampTurnOutcome(messageId, "failed", {
            failureCode: turnFailure.failureCode,
            failureMessage: turnFailure.userMessage,
            failureCategory: turnFailure.errorCategory,
            failureConnection: turnFailure.connectionName,
            failureProfile: turnFailure.profileName,
          });
        }
      },
    });
  };
}
