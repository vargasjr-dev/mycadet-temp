import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { resetDbForTesting } from "../../__tests__/db-test-helpers.js";
import { waitFor as waitForConversationMessageSyncTags } from "../../__tests__/helpers/wait-for.js";
import { useCliRequests } from "../../__tests__/requests-mock.js";
import type { SyncChangedEvent } from "../../api/events/sync-changed.js";
import type { AssistantEventEnvelope } from "../../api/index.js";
import { clearAvatar } from "../../avatar/avatar-store.js";
import {
  conversationMessagesSyncTag,
  conversationMetadataSyncTag,
  SYNC_TAGS,
} from "../../daemon/message-types/sync.js";
import { EVENTS_PUBLISH_IPC_METHOD } from "../../ipc/events-publish-client.js";
import { handleEventsPublish } from "../../ipc/routes/events-ipc-routes.js";
import {
  projectAssistantMessage,
  recordConversationSeenSignal,
} from "../../persistence/conversation-attention-store.js";
import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { assistantEventHub, broadcastMessage } from "../assistant-event-hub.js";
import {
  _resetStreamStateForTesting,
  disableStreamSeqStamping,
} from "../assistant-stream-state.js";
import * as processRole from "../process-role.js";
import { ROUTES as AVATAR_ROUTES } from "../routes/avatar-routes.js";
import { ROUTES as CONVERSATION_LIST_ROUTES } from "../routes/conversation-list-routes.js";
import {
  createConversationResponseSchema,
  ROUTES as CONVERSATION_MANAGEMENT_ROUTES,
} from "../routes/conversation-management-routes.js";
import type { RouteDefinition } from "../routes/types.js";
import {
  DOCUMENTS_CHANGED_COALESCE_MS,
  publishActivationProgressChanged,
  publishConversationListAndMetadataChanged,
  publishConversationMessagesChanged,
  publishConversationTitleChanged,
  publishDocumentsChanged,
  publishIdentityChanged,
} from "./resource-sync-events.js";
import * as daemonNotify from "./worker-daemon-notify.js";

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
        message: "Timed out waiting for conversation sync tag event",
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

await initializeDb();

function clearTables(): void {
  const db = getDb();
  db.run("DELETE FROM conversation_assistant_attention_state");
  db.run("DELETE FROM external_conversation_bindings");
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

function findRoute(
  routes: RouteDefinition[],
  operationId: string,
): RouteDefinition {
  const route = routes.find(
    (candidate) => candidate.operationId === operationId,
  );
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route;
}

function requireSyncTags(message: AssistantEventEnvelope["message"]): string[] {
  if (message.type !== "sync_changed") {
    throw new Error("Expected a sync_changed event");
  }
  return message.tags;
}

describe("conversation sync tags", () => {
  beforeEach(() => {
    clearTables();
  });

  afterAll(() => {
    resetDbForTesting();
  });

  test("rename emits the typed title event and a metadata-only sync tag (no list umbrella)", async () => {
    // Rename is a content-only change: the row stays in place, the list
    // shape is unchanged, only the title field flips. Web patches the
    // single cached row via the typed `conversation_title_updated` event
    // (`patchConversation` in `metadata-handlers.ts`) and the per-
    // conversation `sync_changed` metadata tag is included as a belt-and-
    // suspenders signal for sibling-tab consumers that missed the typed
    // event. No `conversation_list_invalidated` broadcast is emitted.
    const conversation = createConversation("Old title");
    const route = findRoute(
      CONVERSATION_MANAGEMENT_ROUTES,
      "renameConversation",
    );

    const received = await captureEvents(() => {
      route.handler({
        pathParams: { id: conversation.id },
        body: { name: "New title" },
      });
    }, 2);

    expect(received.map((event) => event.message.type)).toEqual([
      "conversation_title_updated",
      "sync_changed",
    ]);
    expect(received[1]!.message).toEqual({
      type: "sync_changed",
      tags: [conversationMetadataSyncTag(conversation.id)],
    });
    // Defense-in-depth: the umbrella `conversationsList` tag would force
    // web to redrain the full paginated list — we deliberately omit it
    // for content-only reasons.
    expect(requireSyncTags(received[1]!.message)).not.toContain(
      SYNC_TAGS.conversationsList,
    );
  });

  test("auto-title generation emits the typed title event and a metadata-only sync tag (no list umbrella)", async () => {
    // Auto-title generation (first-pass on prompt submit, second-pass
    // regeneration, bootstrap, and voice) persists via the title service and
    // broadcasts through `publishConversationTitleChanged` — the same helper
    // the rename route uses. Like a rename, generation is content-only: the
    // row stays in place and only the title flips, so web patches the cached
    // row from the typed `conversation_title_updated` event and the per-
    // conversation metadata tag is the belt-and-suspenders signal. The list
    // umbrella is deliberately omitted so web never redrains the paginated
    // list for a title change.
    const conversation = createConversation("Generating…");

    const received = await captureEvents(() => {
      publishConversationTitleChanged(conversation.id, "Generated title");
    }, 2);

    expect(received.map((event) => event.message.type)).toEqual([
      "conversation_title_updated",
      "sync_changed",
    ]);
    expect(received[1]!.message).toEqual({
      type: "sync_changed",
      tags: [conversationMetadataSyncTag(conversation.id)],
    });
    expect(requireSyncTags(received[1]!.message)).not.toContain(
      SYNC_TAGS.conversationsList,
    );
  });

  test("create emits a sync_changed with the conversationsList umbrella tag", async () => {
    // Create is shape-changing — a row is added to the paginated list,
    // so web must redrain the list (cannot patch a row it has never
    // fetched). The umbrella `conversationsList` tag is the signal for
    // that redrain. Per-conversation metadata is included so any future
    // single-row consumer can patch the freshly added row in place
    // without an extra GET.
    const route = findRoute(
      CONVERSATION_MANAGEMENT_ROUTES,
      "createConversation",
    );
    let conversationId: string | undefined;

    const received = await captureEvents(async () => {
      const result = createConversationResponseSchema.parse(
        await route.handler({
          body: { conversationKey: "sync-create-test" },
        }),
      );
      conversationId = result.id;
    }, 1);

    expect(conversationId).toBeDefined();
    expect(received.map((event) => event.message.type)).toEqual([
      "sync_changed",
    ]);
    expect(received[0]!.message).toEqual({
      type: "sync_changed",
      tags: [
        SYNC_TAGS.conversationsList,
        conversationMetadataSyncTag(conversationId!),
      ],
    });
  });

  test("reorder emits a sync_changed with the umbrella tag and per-conversation metadata tags", async () => {
    // Reorder changes the row position in the paginated list — also
    // shape-changing. The umbrella `conversationsList` tag forces a
    // redrain so the new ordering shows. Per-conversation metadata tags
    // are bundled in to give any single-row consumer a hint that the
    // touched conversations' positions have moved (currently web
    // consumes only the umbrella tag; metadata tags are forward-compat).
    const first = createConversation("First");
    const second = createConversation("Second");
    const route = findRoute(
      CONVERSATION_MANAGEMENT_ROUTES,
      "reorderConversations",
    );

    const received = await captureEvents(() => {
      route.handler({
        body: {
          updates: [
            { conversationId: first.id, displayOrder: 1, isPinned: true },
            { conversationId: second.id, displayOrder: 2, isPinned: false },
          ],
        },
      });
    }, 1);

    expect(received.map((event) => event.message.type)).toEqual([
      "sync_changed",
    ]);
    expect(received[0]!.message).toEqual({
      type: "sync_changed",
      tags: [
        SYNC_TAGS.conversationsList,
        conversationMetadataSyncTag(first.id),
        conversationMetadataSyncTag(second.id),
      ],
    });
  });

  test("record seen emits only a per-conversation metadata sync tag (no list umbrella)", async () => {
    // Seen state is per-conversation attention metadata, not list-
    // shaped. The old behavior emitted `sync_changed` carrying the
    // umbrella `conversationsList` tag, which forced every subscribed
    // web client to redrain the full paginated sidebar on every
    // conversation switch that landed on an unseen conversation (~14
    // requests at ~300 conversations). The current behavior emits a
    // single `sync_changed` with only the per-conversation
    // `conversation:<id>:metadata` tag, which web consumes by GET-and-
    // patching the single cached row via `refreshConversationRow`.
    const conversation = createConversation("Attention");
    projectAssistantMessage({
      conversationId: conversation.id,
      messageId: "assistant-message-1",
      messageAt: 1_700_000_000_000,
    });
    const route = findRoute(CONVERSATION_LIST_ROUTES, "recordConversationSeen");

    const received = await captureEvents(() => {
      route.handler({
        body: {
          conversationId: conversation.id,
          sourceChannel: "cadet",
          signalType: "macos_conversation_opened",
          confidence: "explicit",
          source: "test",
        },
      });
    }, 1);

    expect(received.map((event) => event.message.type)).toEqual([
      "sync_changed",
    ]);
    expect(received[0]!.message).toEqual({
      type: "sync_changed",
      tags: [conversationMetadataSyncTag(conversation.id)],
    });
    // Defense-in-depth: the umbrella `conversationsList` tag would
    // force the very paginated-list drain this redesign exists to
    // avoid. It must not appear here.
    expect(requireSyncTags(received[0]!.message)).not.toContain(
      SYNC_TAGS.conversationsList,
    );
  });

  test("mark unread emits only a per-conversation metadata sync tag (no list umbrella)", async () => {
    // Symmetric with `record seen`: mark-unread flips the per-conversation
    // hasUnseen flag back to true. Same per-conversation sync tag, same
    // absence of list-level fan-out.
    const conversation = createConversation("Attention");
    projectAssistantMessage({
      conversationId: conversation.id,
      messageId: "assistant-message-1",
      messageAt: 1_700_000_000_000,
    });
    recordConversationSeenSignal({
      conversationId: conversation.id,
      sourceChannel: "cadet",
      signalType: "macos_conversation_opened",
      confidence: "explicit",
      source: "test",
    });
    const route = findRoute(CONVERSATION_LIST_ROUTES, "markConversationUnread");

    const received = await captureEvents(() => {
      route.handler({
        body: {
          conversationId: conversation.id,
        },
      });
    }, 1);

    expect(received.map((event) => event.message.type)).toEqual([
      "sync_changed",
    ]);
    expect(received[0]!.message).toEqual({
      type: "sync_changed",
      tags: [conversationMetadataSyncTag(conversation.id)],
    });
    expect(requireSyncTags(received[0]!.message)).not.toContain(
      SYNC_TAGS.conversationsList,
    );
  });

  test("addMessage('assistant') emits a metadata sync tag when attention state transitions", async () => {
    // When an assistant message transitions a conversation from seen to
    // unseen, `addMessage` emits `conversation:<id>:metadata` so the web
    // sidebar picks up the attention state change without a full list
    // refetch. This is the fix for LUM-1907: background processes that
    // add assistant messages (notification delivery, proactive artifacts)
    // now automatically notify clients.
    const conversation = createConversation("Attention sync");

    const received = await captureEvents(async () => {
      await addMessage(
        conversation.id,
        "assistant",
        JSON.stringify([{ type: "text", text: "hello" }]),
      );
    }, 1);

    expect(received.map((event) => event.message.type)).toEqual([
      "sync_changed",
    ]);
    expect(received[0]!.message).toEqual({
      type: "sync_changed",
      tags: [conversationMetadataSyncTag(conversation.id)],
    });
  });

  test("addMessage('assistant') does not emit a metadata sync tag when already unseen", async () => {
    // When the conversation is already unseen (attention cursor was
    // already past the seen cursor), a subsequent assistant message
    // should NOT emit a metadata tag — no state transition occurred.
    const conversation = createConversation("Already unseen");
    await addMessage(
      conversation.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "first" }]),
    );

    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });
    try {
      await addMessage(
        conversation.id,
        "assistant",
        JSON.stringify([{ type: "text", text: "second" }]),
      );
      // Brief wait to ensure no event is emitted
      await new Promise((resolve) => setTimeout(resolve, 50));
      const metadataEvents = received.filter(
        (event) =>
          event.message.type === "sync_changed" &&
          event.message.tags.some((tag: string) => tag.includes(":metadata")),
      );
      expect(metadataEvents).toHaveLength(0);
    } finally {
      subscription.dispose();
    }
  });

  test("addMessage('user') does not emit a metadata sync tag", async () => {
    // User messages never affect attention state — only assistant
    // messages advance the attention cursor via projectAssistantMessage.
    const conversation = createConversation("User message");

    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });
    try {
      await addMessage(
        conversation.id,
        "user",
        JSON.stringify([{ type: "text", text: "hello" }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      const metadataEvents = received.filter(
        (event) =>
          event.message.type === "sync_changed" &&
          event.message.tags.some((tag: string) => tag.includes(":metadata")),
      );
      expect(metadataEvents).toHaveLength(0);
    } finally {
      subscription.dispose();
    }
  });
});

describe("daemon and sidecar publishing", () => {
  beforeEach(async () => {
    await settle();
    _resetStreamStateForTesting();
    spyOn(
      daemonNotify,
      "notifyDaemonConversationListChanged",
    ).mockResolvedValue(undefined);
    spyOn(daemonNotify, "notifyDaemonDocumentsChanged").mockResolvedValue(
      undefined,
    );
  });
  afterEach(() => {
    mock.restore();
    _resetStreamStateForTesting();
  });
  async function settle(): Promise<void> {
    await new Promise((resolve) =>
      setTimeout(resolve, DOCUMENTS_CHANGED_COALESCE_MS + 50),
    );
  }

  /** Run `publish`, then return the `sync_changed` events it put on the hub. */
  async function captureLocalPublishes(
    publish: () => void | Promise<unknown>,
  ): Promise<AssistantEventEnvelope[]> {
    await settle();
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        if (event.message.type === "sync_changed") {
          received.push(event);
        }
      },
    });
    try {
      await publish();
      await settle();
      return received;
    } finally {
      subscription.dispose();
    }
  }

  describe("publishActivationProgressChanged", () => {
    const ipc = useCliRequests();
    test("publishes on the local hub in the daemon, where subscribers live", async () => {
      const events = await captureLocalPublishes(() => {
        publishActivationProgressChanged("client-a");
      });

      expect(events).toHaveLength(1);
      expect(events[0].message).toMatchObject({
        type: "sync_changed",
        tags: ["activation:progress"],
      });
    });

    test("forwards a worker update once through the shared event transport", async () => {
      const role = spyOn(processRole, "isMainDaemonProcess").mockReturnValue(
        false,
      );
      disableStreamSeqStamping();
      ipc.on(EVENTS_PUBLISH_IPC_METHOD, { ok: true });

      expect(
        await captureLocalPublishes(publishActivationProgressChanged),
      ).toEqual([]);
      expect(ipc.calls()).toHaveLength(1);
      const [call] = ipc.calls();
      expect(call.method).toBe(EVENTS_PUBLISH_IPC_METHOD);

      role.mockRestore();
      _resetStreamStateForTesting();
      const events = await captureLocalPublishes(() =>
        handleEventsPublish(call.params ?? {}),
      );
      expect(events).toHaveLength(1);
      expect(events[0].message).toMatchObject({
        type: "sync_changed",
        tags: ["activation:progress"],
      });
    });
  });

  describe("publishDocumentsChanged in a sidecar worker", () => {
    test("hands the broadcast to the daemon instead of publishing into a void", async () => {
      disableStreamSeqStamping();

      const events = await captureLocalPublishes(() => {
        publishDocumentsChanged();
      });

      expect(daemonNotify.notifyDaemonDocumentsChanged).toHaveBeenCalledTimes(
        1,
      );
      expect(events).toEqual([]);
    });

    test("coalesces a burst of worker writes into one hand-off", async () => {
      disableStreamSeqStamping();

      await captureLocalPublishes(() => {
        for (let i = 0; i < 10; i++) {
          publishDocumentsChanged();
        }
      });

      expect(daemonNotify.notifyDaemonDocumentsChanged).toHaveBeenCalledTimes(
        1,
      );
    });

    test("publishes on the local hub in the daemon, where subscribers live", async () => {
      const events = await captureLocalPublishes(() => {
        publishDocumentsChanged();
      });

      expect(daemonNotify.notifyDaemonDocumentsChanged).toHaveBeenCalledTimes(
        0,
      );
      expect(events).toHaveLength(1);
      expect(events[0].message).toMatchObject({ type: "sync_changed" });
    });
  });

  describe("publishConversationListAndMetadataChanged in a sidecar worker", () => {
    test("hands the list invalidation to the daemon instead of publishing into a void", async () => {
      disableStreamSeqStamping();

      const events = await captureLocalPublishes(() => {
        publishConversationListAndMetadataChanged("reordered", "conv-1");
      });

      expect(
        daemonNotify.notifyDaemonConversationListChanged,
      ).toHaveBeenCalledTimes(1);
      expect(
        daemonNotify.notifyDaemonConversationListChanged,
      ).toHaveBeenCalledWith("reordered", ["conv-1"]);
      expect(events).toEqual([]);
    });

    test("publishes on the local hub in the daemon, where subscribers live", async () => {
      const events = await captureLocalPublishes(() => {
        publishConversationListAndMetadataChanged("reordered", "conv-1");
      });

      expect(
        daemonNotify.notifyDaemonConversationListChanged,
      ).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      expect(events[0].message).toMatchObject({
        type: "sync_changed",
        tags: ["conversations:list", "conversation:conv-1:metadata"],
      });
    });
  });
});
