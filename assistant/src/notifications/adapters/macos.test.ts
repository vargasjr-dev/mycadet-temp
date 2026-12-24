import { rmSync, writeFileSync } from "node:fs";
import { afterEach } from "bun:test";
import { beforeEach, describe, expect, test } from "bun:test";

import { captureSyncEvents } from "../../__tests__/helpers/capture-broadcasts.js";
import { seedHistory } from "../../__tests__/helpers/conversation-history.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import type { AssistantEvent } from "../../api/index.js";
import { getSqlite } from "../../persistence/db-connection.js";
import type { BroadcastMessageOptions } from "../../runtime/assistant-event-hub.js";
import { getWorkspacePromptPath } from "../../util/layout.js";
import type { ChannelDeliveryPayload, ChannelDestination } from "../types.js";
import { CadetAdapter } from "./macos.js";

useWorkspaceDatabase();

afterEach(() => {
  getSqlite().exec("DROP TRIGGER IF EXISTS temp.fail_update");
});
function messageBody() {
  return getSqlite()
    .query<
      { content: string },
      []
    >("SELECT content FROM messages WHERE id='msg-1'")
    .get()?.content;
}

const messagesInvalidated: string[] = [];

captureSyncEvents((tags) => {
  messagesInvalidated.push(...tags.filter((tag) => tag.endsWith(":messages")));
});

function makePayload(
  overrides?: Partial<ChannelDeliveryPayload>,
): ChannelDeliveryPayload {
  return {
    deliveryId: "delivery-uuid-1",
    sourceEventName: "schedule.notify",
    copy: { title: "Reminder", body: "Hello" },
    urgency: "medium",
    ...overrides,
  };
}

function makeDestination(
  overrides?: Partial<ChannelDestination>,
): ChannelDestination {
  return {
    channel: "cadet",
    ...overrides,
  };
}

function captureBroadcast(): {
  adapter: CadetAdapter;
  sent: AssistantEvent[];
  conversationIds: Array<string | undefined>;
} {
  const sent: AssistantEvent[] = [];
  const conversationIds: Array<string | undefined> = [];
  const adapter = new CadetAdapter((msg, conversationId) => {
    sent.push(msg);
    conversationIds.push(conversationId);
  });
  return { adapter, sent, conversationIds };
}

function requireNotificationIntent(event: AssistantEvent | undefined) {
  if (event?.type !== "notification_intent") {
    throw new Error("Expected a notification intent");
  }
  return event;
}

const identityPath = getWorkspacePromptPath("IDENTITY.md");
function writeAssistantName(name: string) {
  writeFileSync(identityPath, `**Name:** ${name}\n`);
}

beforeEach(() => {
  rmSync(identityPath, { force: true });
});

describe("CadetAdapter silent flag", () => {
  test("non-urgent (low) urgency broadcasts silent: true", async () => {
    const { adapter, sent } = captureBroadcast();
    const result = await adapter.send(
      makePayload({ urgency: "low" }),
      makeDestination(),
    );

    expect(result.success).toBe(true);
    expect(sent).toHaveLength(1);
    const intent = requireNotificationIntent(sent[0]);
    expect(intent.type).toBe("notification_intent");
    expect(intent.silent).toBe(true);
  });

  test("non-urgent (medium) urgency broadcasts silent: true", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(makePayload({ urgency: "medium" }), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.silent).toBe(true);
  });

  test("urgent (high) urgency broadcasts silent: false", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(makePayload({ urgency: "high" }), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.silent).toBe(false);
  });

  test("critical urgency broadcasts silent: false", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(makePayload({ urgency: "critical" }), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.silent).toBe(false);
  });

  test("broadcasts title, body, deepLinkTarget, and deliveryId verbatim", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(
      makePayload({
        deliveryId: "delivery-xyz",
        copy: { title: "T", body: "B" },
        deepLinkTarget: { conversationId: "conv-abc" },
        urgency: "high",
      }),
      makeDestination(),
    );

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.deliveryId).toBe("delivery-xyz");
    expect(intent.title).toBe("T");
    expect(intent.body).toBe("B");
    expect(intent.deepLinkMetadata).toEqual({ conversationId: "conv-abc" });
    expect(intent.silent).toBe(false);
  });
});

describe("CadetAdapter remotePushDispatched pass-through", () => {
  test("broadcasts remote push acceptance fields verbatim", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(
      makePayload({
        remotePushDispatched: true,
        remotePushPlatforms: ["ios"],
      }),
      makeDestination(),
    );

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.remotePushDispatched).toBe(true);
    expect(intent.remotePushPlatforms).toEqual(["ios"]);
  });

  test("broadcasts remotePushDispatched: false verbatim", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(
      makePayload({ remotePushDispatched: false }),
      makeDestination(),
    );

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.remotePushDispatched).toBe(false);
  });

  test("leaves remotePushDispatched undefined when absent from the payload", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(makePayload(), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.remotePushDispatched).toBeUndefined();
  });
});

describe("CadetAdapter assistant name", () => {
  test("broadcasts the current verified assistant name after trimming it", async () => {
    writeAssistantName("  Example Assistant  ");
    const { adapter, sent } = captureBroadcast();

    await adapter.send(makePayload(), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.assistantName).toBe("Example Assistant");
  });

  test("omits the assistant name when it is unavailable", async () => {
    const { adapter, sent } = captureBroadcast();

    await adapter.send(makePayload(), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.assistantName).toBeUndefined();
    expect("assistantName" in intent).toBe(false);
  });

  test("omits a blank assistant name", async () => {
    writeAssistantName(" \t\n ");
    const { adapter, sent } = captureBroadcast();

    await adapter.send(makePayload(), makeDestination());

    const intent = requireNotificationIntent(sent[0]);
    expect(intent.assistantName).toBeUndefined();
    expect("assistantName" in intent).toBe(false);
  });

  test("reflects a renamed assistant on the next intent", async () => {
    writeAssistantName("Assistant A");
    const { adapter, sent } = captureBroadcast();
    await adapter.send(makePayload(), makeDestination());

    writeAssistantName("Assistant B");
    await adapter.send(makePayload(), makeDestination());

    const intents = sent.map(requireNotificationIntent);
    expect(intents.map((intent) => intent.assistantName)).toEqual([
      "Assistant A",
      "Assistant B",
    ]);
  });

  test("keeps notification intents outside conversation replay scope", async () => {
    writeAssistantName("Example Assistant");
    const { adapter, sent, conversationIds } = captureBroadcast();

    await adapter.send(makePayload(), makeDestination());

    expect(conversationIds).toEqual([undefined]);
    expect("conversationId" in sent[0]!).toBe(false);
  });
});

describe("CadetAdapter update", () => {
  beforeEach(() => {
    seedHistory("conv-1", [
      { id: "msg-1", role: "assistant", content: "Original" },
    ]);
    messagesInvalidated.length = 0;
  });

  test("rewrites the persisted conversation message with the new body", async () => {
    const { adapter } = captureBroadcast();

    const result = await adapter.update!(
      {
        deliveryId: "delivery-1",
        destination: "cadet",
        messageId: "msg-1",
        conversationId: "conv-1",
      },
      { title: "Daily Briefing", body: "Revised briefing text." },
    );

    expect(result.success).toBe(true);
    expect(result.messageId).toBe("msg-1");
    expect(messageBody()).toBe("Revised briefing text.");

    // A client holding the conversation open refetches on this tag alone.
    expect(messagesInvalidated).toEqual(["conversation:conv-1:messages"]);
  });

  test("rewrites without a conversation to invalidate", async () => {
    // Deliveries recorded before the pairing carried a conversation have none
    // to name, and the rewrite still stands on its own.
    const { adapter } = captureBroadcast();

    const result = await adapter.update!(
      { deliveryId: "delivery-1", destination: "cadet", messageId: "msg-1" },
      { body: "Revised briefing text." },
    );

    expect(result.success).toBe(true);
    expect(messageBody()).toBe("Revised briefing text.");
    expect(messagesInvalidated).toHaveLength(0);
  });

  test("leaves the message untouched on a title-only edit", async () => {
    // The feed rewrites its summary only when the patch carries a body, so
    // writing the title here would put the conversation out of step with the
    // card it is supposed to match.
    const { adapter } = captureBroadcast();

    const result = await adapter.update!(
      { deliveryId: "delivery-1", destination: "cadet", messageId: "msg-1" },
      { title: "Daily Briefing" },
    );

    expect(result.success).toBe(true);
    expect(messageBody()).toBe("Original");
  });

  test("writes an empty body through, matching the feed summary patch", async () => {
    const { adapter } = captureBroadcast();

    await adapter.update!(
      { deliveryId: "delivery-1", destination: "cadet", messageId: "msg-1" },
      { title: "Daily Briefing", body: "" },
    );

    expect(messageBody()).toBe("");
  });

  test("skips deliveries that persisted no conversation message", async () => {
    const { adapter } = captureBroadcast();

    const result = await adapter.update!(
      { deliveryId: "delivery-1", destination: "cadet", messageId: null },
      { body: "Revised briefing text." },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("missing_message_id");
    expect(messageBody()).toBe("Original");
  });

  test("reports failure without throwing when the write fails", async () => {
    const { adapter } = captureBroadcast();
    getSqlite().exec(
      "CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'DB write failed'); END",
    );

    const result = await adapter.update!(
      { deliveryId: "delivery-1", destination: "cadet", messageId: "msg-1" },
      { body: "Revised briefing text." },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("DB write failed");
  });
});

describe("CadetAdapter guardian scoping", () => {
  function captureOptions(): {
    adapter: CadetAdapter;
    options: Array<BroadcastMessageOptions | undefined>;
    intents: AssistantEvent[];
  } {
    const options: Array<BroadcastMessageOptions | undefined> = [];
    const intents: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg, _conversationId, opts) => {
      options.push(opts);
      intents.push(msg);
    });
    return { adapter, options, intents };
  }

  test("a guardian-sensitive intent is delivered only to the guardian's connections", async () => {
    const { adapter, options, intents } = captureOptions();
    await adapter.send(
      makePayload({ sourceEventName: "guardian.question", urgency: "high" }),
      makeDestination({ metadata: { guardianPrincipalId: "principal-g" } }),
    );

    expect(options).toEqual([{ targetActorPrincipalId: "principal-g" }]);
    expect(intents[0]).toMatchObject({
      targetGuardianPrincipalId: "principal-g",
    });
  });

  test("an ordinary intent is broadcast to every connection", async () => {
    const { adapter, options } = captureOptions();
    await adapter.send(
      makePayload({ sourceEventName: "schedule.notify" }),
      makeDestination({ metadata: { guardianPrincipalId: "principal-g" } }),
    );

    expect(options).toEqual([{ targetActorPrincipalId: undefined }]);
  });

  test.each(["chat.assistant_reply", "schedule.result", "activity.complete"])(
    "%s remains recipient-scoped without the legacy guardian-card marker",
    async (sourceEventName) => {
      const intents: AssistantEvent[] = [];
      const scopes: Array<BroadcastMessageOptions | undefined> = [];
      const adapter = new CadetAdapter((message, _conversationId, options) => {
        intents.push(message);
        scopes.push(options);
      });
      const result = await adapter.send(
        makePayload({
          sourceEventName,
          urgency: "medium",
          contextPayload: {
            completion: {
              workId: "task-1",
              conversationId: "conv-result",
              recipientPrincipalId: "principal-g",
              owner: "parent_continuation",
            },
          },
        }),
        makeDestination({ metadata: { guardianPrincipalId: "principal-g" } }),
      );

      expect(result.success).toBe(true);
      expect(scopes).toEqual([{ targetActorPrincipalId: "principal-g" }]);
      expect(intents[0]).toMatchObject({
        silent: false,
        targetGuardianPrincipalId: undefined,
      });
    },
  );

  test("a completion with no resolved recipient sends no preview", async () => {
    const { adapter, sent } = captureBroadcast();
    const result = await adapter.send(
      makePayload({ sourceEventName: "chat.assistant_reply" }),
      makeDestination(),
    );

    expect(result).toEqual({
      success: false,
      error: "completion recipient unavailable",
    });
    expect(sent).toEqual([]);
  });

  test.each([
    null,
    {},
    {
      workId: "task-1",
      conversationId: "conv-private",
      recipientPrincipalId: "principal-1",
      owner: "unknown",
    },
  ])(
    "malformed ownership %j never broadcasts a private preview",
    async (completion) => {
      const { adapter, options, intents } = captureOptions();
      const result = await adapter.send(
        makePayload({
          sourceEventName: "activity.complete",
          urgency: "high",
          copy: { title: "Private result", body: "Sensitive result preview." },
          contextPayload: { completion },
        }),
        makeDestination({ metadata: { guardianPrincipalId: "principal-1" } }),
      );

      expect(result).toEqual({
        success: false,
        error: "completion recipient unavailable",
      });
      expect(intents).toEqual([]);
      expect(options).toEqual([]);
    },
  );

  test("honors broadcaster presentation independently of urgency", async () => {
    const { adapter, sent } = captureBroadcast();
    await adapter.send(
      makePayload({
        sourceEventName: "chat.assistant_reply",
        urgency: "medium",
        silent: true,
      }),
      makeDestination({ metadata: { guardianPrincipalId: "principal-g" } }),
    );

    expect(sent[0]).toMatchObject({ silent: true });
  });
});

import assert from "node:assert/strict";

function notificationIntent(event: AssistantEvent | undefined) {
  assert(
    event?.type === "notification_intent",
    "Expected a notification intent",
  );
  return event;
}

describe("CadetAdapter", () => {
  test("broadcasts notification_intent with deepLinkMetadata from payload", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    await adapter.send(
      {
        sourceEventName: "test.event",
        copy: { title: "Alert", body: "Something happened" },
        deepLinkTarget: {
          conversationId: "conv-123",
          conversationType: "notification",
        },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    expect(messages).toHaveLength(1);
    const msg = notificationIntent(messages[0]);
    expect(msg.type).toBe("notification_intent");
    expect(msg.title).toBe("Alert");
    expect(msg.body).toBe("Something happened");
    expect(msg.deepLinkMetadata).toEqual({
      conversationId: "conv-123",
      conversationType: "notification",
    });
  });

  test("broadcasts notification_intent without deepLinkMetadata when absent", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    await adapter.send(
      {
        sourceEventName: "test.event",
        copy: { title: "Alert", body: "No deep link" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    expect(messages).toHaveLength(1);
    const msg = notificationIntent(messages[0]);
    expect(msg.type).toBe("notification_intent");
    expect(msg.deepLinkMetadata).toBeUndefined();
  });

  test("includes conversationId in deepLinkMetadata for navigation", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    const conversationId = "conv-deep-link-test";
    await adapter.send(
      {
        sourceEventName: "guardian.question",
        copy: { title: "Guardian Question", body: "What is the code?" },
        deepLinkTarget: { conversationId },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const msg = notificationIntent(messages[0]);
    const metadata = msg.deepLinkMetadata!;
    expect(metadata.conversationId).toBe(conversationId);
  });

  test("returns success: true on successful broadcast", async () => {
    const adapter = new CadetAdapter(() => {});

    const result = await adapter.send(
      {
        sourceEventName: "test.event",
        copy: { title: "T", body: "B" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    expect(result.success).toBe(true);
  });

  test("returns success: false when broadcast throws", async () => {
    const adapter = new CadetAdapter(() => {
      throw new Error("connection lost");
    });

    const result = await adapter.send(
      {
        sourceEventName: "test.event",
        copy: { title: "T", body: "B" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("connection lost");
  });

  test("sourceEventName is included in the event payload", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    await adapter.send(
      {
        sourceEventName: "guardian.question",
        copy: { title: "Alert", body: "Body" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const msg = notificationIntent(messages[0]);
    expect(msg.sourceEventName).toBe("guardian.question");
  });

  test("deepLinkMetadata with conversationId enables client-side navigation", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    // Simulate a notification that should deep-link to a specific conversation
    await adapter.send(
      {
        sourceEventName: "activity.complete",
        copy: { title: "Task Done", body: "Your task has completed" },
        deepLinkTarget: {
          conversationId: "conv-task-run-42",
          workItemId: "work-item-7",
        },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const msg = notificationIntent(messages[0]);
    const metadata = msg.deepLinkMetadata!;
    expect(metadata.conversationId).toBe("conv-task-run-42");
    expect(metadata.workItemId).toBe("work-item-7");
  });

  test("deep-link payload includes messageId when present", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    await adapter.send(
      {
        sourceEventName: "guardian.question",
        copy: { title: "Question", body: "Body" },
        deepLinkTarget: { conversationId: "conv-1", messageId: "msg-1" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const msg = notificationIntent(messages[0]);
    const metadata = msg.deepLinkMetadata!;
    expect(metadata.messageId).toBe("msg-1");
  });

  // ── Deep-link conversationId present regardless of reuse/new ──────

  test("deep-link payload includes conversationId for a newly created conversation", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    // Simulates the broadcaster merging pairing.conversationId into deep-link
    // for a newly created notification conversation (start_new path)
    await adapter.send(
      {
        sourceEventName: "schedule.notify",
        copy: { title: "Reminder", body: "Take out the trash" },
        deepLinkTarget: { conversationId: "conv-new-convo-001" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const msg = notificationIntent(messages[0]);
    const metadata = msg.deepLinkMetadata!;
    expect(metadata.conversationId).toBe("conv-new-convo-001");
  });

  test("deep-link payload includes conversationId for a reused conversation", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    // Simulates the broadcaster merging pairing.conversationId into deep-link
    // for a reused notification conversation (reuse_existing path)
    await adapter.send(
      {
        sourceEventName: "schedule.notify",
        copy: {
          title: "Follow-up",
          body: "Still need to take out the trash",
        },
        deepLinkTarget: { conversationId: "conv-reused-convo-042" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const msg = notificationIntent(messages[0]);
    const metadata = msg.deepLinkMetadata!;
    expect(metadata.conversationId).toBe("conv-reused-convo-042");
  });

  // ── Reused conversation deep-link stability regressions ─────────────────

  test("reused conversation preserves the same conversationId across follow-up notifications", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    const stableConversationId = "conv-bound-telegram-dest-001";

    // First notification to a bound destination
    await adapter.send(
      {
        sourceEventName: "guardian.question",
        copy: { title: "Question 1", body: "Allow file read?" },
        deepLinkTarget: {
          conversationId: stableConversationId,
          messageId: "msg-seed-1",
        },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    // Follow-up notification reuses the same bound conversation
    await adapter.send(
      {
        sourceEventName: "guardian.question",
        copy: { title: "Question 2", body: "Allow network access?" },
        deepLinkTarget: {
          conversationId: stableConversationId,
          messageId: "msg-seed-2",
        },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    expect(messages).toHaveLength(2);

    const meta1 = notificationIntent(messages[0]).deepLinkMetadata!;
    const meta2 = notificationIntent(messages[1]).deepLinkMetadata!;

    // Both deep links point to the same conversation
    expect(meta1.conversationId).toBe(stableConversationId);
    expect(meta2.conversationId).toBe(stableConversationId);

    // But each has a distinct messageId for scroll-to-message targeting
    expect(meta1.messageId).toBe("msg-seed-1");
    expect(meta2.messageId).toBe("msg-seed-2");
  });

  test("reused conversation deep-link messageId changes per delivery for scroll targeting", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    const conversationId = "conv-reused-scroll-test";

    await adapter.send(
      {
        sourceEventName: "schedule.notify",
        copy: { title: "Reminder", body: "First" },
        deepLinkTarget: { conversationId, messageId: "msg-a" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    await adapter.send(
      {
        sourceEventName: "schedule.notify",
        copy: { title: "Reminder", body: "Second" },
        deepLinkTarget: { conversationId, messageId: "msg-b" },
        urgency: "medium",
      },
      { channel: "cadet" },
    );

    const meta1 = notificationIntent(messages[0]).deepLinkMetadata!;
    const meta2 = notificationIntent(messages[1]).deepLinkMetadata!;

    // Same conversation but different message targets
    expect(meta1.conversationId).toBe(conversationId);
    expect(meta2.conversationId).toBe(conversationId);
    expect(meta1.messageId).not.toBe(meta2.messageId);
  });

  test("deep-link metadata is stable when conversation is reused via binding-key continuation", async () => {
    const messages: AssistantEvent[] = [];
    const adapter = new CadetAdapter((msg) => messages.push(msg));

    // Simulates the binding-key continuation path: multiple notifications
    // to the same voice destination reuse the same bound conversation, and
    // the deep-link metadata should reflect the bound conversation ID
    // rather than creating a new one each time.
    const boundConvId = "conv-voice-bound-+15551234567";

    for (const body of ["Alert 1", "Alert 2", "Alert 3"]) {
      await adapter.send(
        {
          sourceEventName: "activity.complete",
          copy: { title: "Activity", body },
          deepLinkTarget: { conversationId: boundConvId },
          urgency: "medium",
        },
        { channel: "cadet" },
      );
    }

    expect(messages).toHaveLength(3);

    // All three notifications deep-link to the same bound conversation
    for (const msg of messages) {
      const metadata = notificationIntent(msg).deepLinkMetadata!;
      expect(metadata.conversationId).toBe(boundConvId);
    }
  });
});
