import { beforeEach } from "bun:test";

import { AgentLoop } from "../../agent/loop.js";
import type { Conversation } from "../../daemon/conversation.js";
import {
  getMessages,
  parseMessageMetadata,
} from "../../persistence/conversation-crud.js";
import type {
  Message,
  Provider,
  ProviderResponse,
} from "../../providers/types.js";
import { seedHistory } from "./conversation-history.js";
import { useConversationRegistry } from "./conversation-registry.js";
import { createMockProvider, textResponse } from "./mock-provider.js";
import { useMemorySecureKeys } from "./secure-keys.js";
import { useWorkspaceDatabase } from "./workspace-database.js";

/** Run the wake through the real loop and capture turn state at the provider boundary. */
export function useWakeTurns(...ids: string[]) {
  useMemorySecureKeys();
  useWorkspaceDatabase();
  const registry = useConversationRegistry();
  const turns: ReturnType<typeof snapshot>[] = [];
  function snapshot(id: string, conversation: Conversation) {
    const row = getMessages(id).at(-1);
    const metadata = parseMessageMetadata(row?.metadata ?? null);
    return {
      conversationId: id,
      profile: conversation.currentTurnOverrideProfile ?? undefined,
      trustContext: conversation.currentTurnTrustContext,
      clientless: conversation.currentTurnIsNonInteractive,
      cronRunId: conversation.currentTurnCronRunId ?? undefined,
      trigger: row?.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join(""),
      source: metadata?.backgroundEventSource,
      backgroundToolCompletion: metadata?.backgroundToolCompletion,
    };
  }
  function register(id: string, onTurn?: () => ProviderResponse | void) {
    const messages: Message[] = [];
    const { provider } = createMockProvider([textResponse("")]);
    const scripted: Provider = {
      ...provider,
      async sendMessage(history, options) {
        turns.push(snapshot(id, conversation));
        return onTurn?.() ?? provider.sendMessage(history, options);
      },
    };
    const agentLoop = new AgentLoop({
      conversationId: id,
      provider: scripted,
      systemPrompt: "Test wake",
    });
    const conversation = registry.register(id, {
      messages,
      agentLoop,
      provider: scripted,
      skillProjectionState: new Map(),
      getMessages: () => messages,
      trimAgedSightFrames: (input) => input,
      isProcessing: () => false,
      waitForIdle: async () => true,
      setProcessing: () => {},
      setTrustContext: () => {},
      getTurnChannelContext: () => null,
      getTurnInterfaceContext: () => null,
      kickDrainQueue: async () => {},
      maybeCompact: async () => null,
      syncLoopSystemPrompt: () => {},
      buildCurrentSystemPrompt: () => "test",
    });
    return conversation;
  }
  beforeEach(() => {
    turns.length = 0;
    for (const id of ids) {
      seedHistory(id, []);
      register(id);
    }
  });
  return { register, turns };
}
