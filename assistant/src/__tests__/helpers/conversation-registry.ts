import { afterEach, beforeEach } from "bun:test";

import type { Conversation } from "../../daemon/conversation.js";
import {
  clearConversations,
  conversationEntries,
  removeSubagentConversation,
  setConversation,
  setSubagentConversation,
} from "../../daemon/conversation-registry.js";
import { asConversation } from "./mock-conversation.js";

/** Seed the real resident registry and restore its previous entries after each test. */
export function useConversationRegistry() {
  let previous: [string, Conversation][] = [];
  const children = new Map<string, Conversation>();
  beforeEach(() => {
    previous = Array.from(conversationEntries());
    clearConversations();
  });
  afterEach(() => {
    clearConversations();
    for (const [id, conversation] of previous) {
      setConversation(id, conversation);
    }
    for (const [id, conversation] of children) {
      removeSubagentConversation(id, conversation);
    }
    children.clear();
  });
  return {
    register(id: string, fields: Partial<Conversation> = {}) {
      const conversation = asConversation({ ...fields, conversationId: id });
      setConversation(id, conversation);
      return conversation;
    },
    registerSubagent(id: string, fields: Partial<Conversation>) {
      const conversation = asConversation({ ...fields, conversationId: id });
      children.set(id, conversation);
      setSubagentConversation(id, conversation);
      return conversation;
    },
  };
}
