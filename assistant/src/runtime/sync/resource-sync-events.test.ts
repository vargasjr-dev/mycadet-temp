import { describe, expect, mock, test } from "bun:test";

mock.module("../../avatar/sync-avatar.js", () => ({
  syncAvatarToCloud: () => {},
}));
mock.module("../../telemetry/telemetry-events-outbox.js", () => ({
  recordTelemetryEvent: () => ({ id: "evt", createdAt: 0 }),
}));

import { waitFor as waitForConversationMessageSyncTags } from "../../__tests__/helpers/wait-for.js";
import type { SyncChangedEvent } from "../../api/events/sync-changed.js";
import type { AssistantEventEnvelope } from "../../api/index.js";
import { clearAvatar } from "../../avatar/avatar-store.js";
import { SYNC_TAGS } from "../../daemon/message-types/sync.js";
import { conversationMessagesSyncTag } from "../../daemon/message-types/sync.js";
import { assistantEventHub } from "../assistant-event-hub.js";
import { broadcastMessage } from "../assistant-event-hub.js";
import { ROUTES as AVATAR_ROUTES } from "../routes/avatar-routes.js";
import { publishIdentityChanged } from "./resource-sync-events.js";
import { publishConversationMessagesChanged } from "./resource-sync-events.js";

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for avatar/identity sync event");
}

describe("avatar and identity sync events", () => {
  test("notify_avatar_updated emits legacy avatar event and sync tag", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      const route = AVATAR_ROUTES.find(
        (candidate) => candidate.operationId === "notify_avatar_updated",
      );
      expect(route).toBeDefined();

      await route!.handler({});
      await waitFor(() => received.length === 2);

      expect(received.map((event) => event.message.type)).toEqual([
        "avatar_updated",
        "sync_changed",
      ]);
      expect(received[1].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantAvatar],
      });
    } finally {
      subscription.dispose();
    }
  });

  test("a store mutation publishes the avatar event and sync tag on its own", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      clearAvatar();
      await waitFor(() => received.length === 2);

      expect(received.map((event) => event.message.type)).toEqual([
        "avatar_updated",
        "sync_changed",
      ]);
      expect(received[1].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantAvatar],
      });
    } finally {
      subscription.dispose();
    }
  });

  test("identity changes emit legacy identity event and identity sync tags", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      publishIdentityChanged({
        name: "Sage",
        role: "Assistant",
        personality: "Calm",
        emoji: ":sparkles:",
        home: "San Francisco",
      });
      await waitFor(() => received.length === 2);

      expect(received.map((event) => event.message.type)).toEqual([
        "identity_changed",
        "sync_changed",
      ]);
      expect(received[0].message).toMatchObject({
        type: "identity_changed",
        name: "Sage",
      });
      expect(received[1].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantIdentity],
      });
    } finally {
      subscription.dispose();
    }
  });
});

async function captureEvents(
  action: () => void | Promise<unknown>,
  expectedCount: number,
): Promise<AssistantEventEnvelope[]> {
  const received: AssistantEventEnvelope[] = [];
  const subscription = assistantEventHub.subscribe({
    type: "process",
    callback: (event) => {
      received.push(event);
    },
  });
  try {
    await action();
    await waitForConversationMessageSyncTags(
      () => received.length >= expectedCount,
      {
        message: "Timed out waiting for conversation message sync tag event",
      },
    );
    return received;
  } finally {
    subscription.dispose();
  }
}

function syncMessages(events: AssistantEventEnvelope[]): SyncChangedEvent[] {
  return events
    .map((event) => event.message)
    .filter(
      (message): message is SyncChangedEvent => message.type === "sync_changed",
    );
}

describe("conversation message sync tags", () => {
  test("message-history publisher emits the conversation messages tag", async () => {
    const received = await captureEvents(() => {
      publishConversationMessagesChanged("conversation-123");
    }, 1);

    expect(syncMessages(received)).toEqual([
      {
        type: "sync_changed",
        tags: [conversationMessagesSyncTag("conversation-123")],
      },
    ]);
  });

  test("callers can sequence user echo before the message-history tag", async () => {
    const received = await captureEvents(() => {
      broadcastMessage({
        type: "user_message_echo",
        conversationId: "conversation-123",
        text: "Hello from another client",
        messageId: "message-123",
      });
      publishConversationMessagesChanged("conversation-123");
    }, 2);

    expect(received.map((event) => event.message.type)).toEqual([
      "user_message_echo",
      "sync_changed",
    ]);
    expect(syncMessages(received)).toEqual([
      {
        type: "sync_changed",
        tags: [conversationMessagesSyncTag("conversation-123")],
      },
    ]);
  });

  test("token deltas do not emit message-history sync tags", async () => {
    const received = await captureEvents(() => {
      broadcastMessage({
        type: "assistant_text_delta",
        conversationId: "conversation-123",
        text: "partial",
      });
    }, 1);

    expect(received.map((event) => event.message.type)).toEqual([
      "assistant_text_delta",
    ]);
    expect(syncMessages(received)).toEqual([]);
  });
});
