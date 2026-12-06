/**
 * The live-call question notifier persists its row after the voice turn has
 * settled. The per-turn trust field is not cleared at release, so at that
 * moment it can still hold the finished turn's actor while voice cleanup has
 * restored the conversation's resting trust. The row must carry the owner,
 * not the stale turn actor.
 */
import { describe, expect, test } from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { fireCallQuestionNotifier } from "../calls/call-state.js";
import { createCallSession } from "../calls/call-store.js";
import { registerConversationNotifiers } from "../daemon/conversation-notifiers.js";
import {
  createConversation,
  getMessages,
  parseMessageMetadata,
} from "../persistence/conversation-crud.js";
import { initializeDb } from "../persistence/db-init.js";

await initializeDb();

describe("live-call question provenance", () => {
  test("a row persisted after the turn settled carries the owner, not the stale turn actor", async () => {
    const conversation = createConversation({ title: "Call notifier" });
    const session = createCallSession({
      conversationId: conversation.id,
      provider: "twilio",
      fromNumber: "+15550001",
      toNumber: "+15550100",
    });

    registerConversationNotifiers(
      conversation.id,
      asConversation({
        emit: () => {},
        messages: [],
        // Voice cleanup restored the owner; the per-turn field still holds the
        // finished voice turn's contact.
        trustContext: {
          trustClass: "guardian",
          sourceChannel: "cadet",
        },
        currentTurnTrustContext: {
          trustClass: "trusted_contact",
          sourceChannel: "phone",
          requesterExternalUserId: "caller-1",
        },
      }),
    );

    fireCallQuestionNotifier(conversation.id, session.id, "Which slot works?");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const rows = getMessages(conversation.id);
    expect(rows).toHaveLength(1);
    expect(
      parseMessageMetadata(rows[0]!.metadata)?.provenanceTrustClass,
    ).toBe("guardian");
  });
});
