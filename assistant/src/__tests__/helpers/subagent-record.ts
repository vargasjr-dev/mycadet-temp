import { upsertSubagentRecord } from "../../persistence/subagent-store.js";
import { getSubagentManager } from "../../subagent/manager.js";
export function seedSubagent(
  id: string,
  {
    conversationId,
    label,
    status,
    parentToolUseId = null,
    parentConversationId = "parent-conv",
  }: {
    conversationId: string;
    label: string;
    status: string;
    parentToolUseId?: string | null;
    parentConversationId?: string;
  },
  live = false,
) {
  upsertSubagentRecord({
    id,
    conversationId,
    parentConversationId,
    label,
    status,
    parentToolUseId,
    role: "worker",
    objective: "test",
    isFork: false,
    sendResultToUser: null,
    error: null,
    createdAt: Date.now(),
    startedAt: null,
    completedAt: null,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCost: 0,
  });
  if (live) {
    const manager = getSubagentManager();
    manager.rehydrateFromDb();
    const state = manager.getState(id);
    if (!state) {
      throw new Error("Child was not loaded");
    }
    // Rehydration interrupts in-flight children. Model an active turn in the live manager.
    if (status === "running") {
      state.status = "running";
    }
    return state;
  }
}
