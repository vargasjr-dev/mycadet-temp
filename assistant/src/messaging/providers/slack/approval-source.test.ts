import { describe, expect, test } from "bun:test";

import { createConversation } from "../../../persistence/conversation-crud.js";
import { initializeDb } from "../../../persistence/db-init.js";
import { upsertBinding } from "../../../persistence/external-conversation-store.js";
import { resolveSlackApprovalSource } from "./approval-source.js";

await initializeDb();

const HINT = {
  requesterChatId: "C0123CHANNEL",
  sourceMessageId: "1700000000.000100",
};

async function bindSlackChat(
  externalChatId: string,
  externalChatName: string | null,
) {
  const { id } = await createConversation({ title: "Slack approval" });
  upsertBinding({
    conversationId: id,
    sourceChannel: "slack",
    externalChatId,
    externalChatName,
  });
  return id;
}

describe("resolveSlackApprovalSource chat names", () => {
  test("the binding's chat name rides the reference", async () => {
    const id = await bindSlackChat("C0123CHANNEL", "user-feedback");
    const reference = resolveSlackApprovalSource(id, HINT);
    expect(reference?.sourceChatId).toBe("C0123CHANNEL");
    expect(reference?.sourceChatName).toBe("user-feedback");
  });

  test("a binding for a different chat never lends its name", async () => {
    const id = await bindSlackChat("C0OTHER", "somewhere-else");
    const reference = resolveSlackApprovalSource(id, HINT);
    expect(reference?.sourceChatId).toBe("C0123CHANNEL");
    expect(reference?.sourceChatName).toBeUndefined();
  });

  test("an unnamed binding leaves the reference nameless", async () => {
    const id = await bindSlackChat("C0123CHANNEL", null);
    const reference = resolveSlackApprovalSource(id, HINT);
    expect(reference?.sourceChatName).toBeUndefined();
  });
});
