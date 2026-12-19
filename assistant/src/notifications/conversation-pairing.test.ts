import assert from "node:assert/strict";
/**
 * Regression tests for notification conversation pairing.
 *
 * Validates that pairDeliveryWithConversation materializes conversations
 * and messages according to the channel's conversation strategy, handles
 * conversation reuse decisions, binding-key reuse for continue_existing channels,
 * and that errors in pairing never break the notification pipeline.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import * as crud from "../persistence/conversation-crud.js";
import { getOrCreateConversation } from "../persistence/conversation-key-store.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  buildScopedConversationKey,
  resolveInboundConversation,
} from "../persistence/delivery-crud.js";
import * as bindings from "../persistence/external-conversation-store.js";
import * as sync from "../runtime/sync/resource-sync-events.js";
import { enforceGuardianRequestConversationAffinity } from "./decision-engine.js";
import type { NotificationDecision } from "./types.js";

await initializeDb();

let mockConversationId = "conv-001";
let mockMessageId = "msg-001";
let createConversationShouldThrow = false;
let addMessageShouldThrow = false;

/** Simulated existing conversations for getConversation mock. */
let mockExistingConversations: Record<
  string,
  {
    id: string;
    source: string;
    title: string | null;
    conversationType?: string;
  }
> = {};

const createConversationMock = mock(
  (..._args: Parameters<typeof createConversation>) => {
    if (createConversationShouldThrow) {
      throw new Error("DB write failed");
    }
    return { id: mockConversationId };
  },
);

const addMessageMock = mock((..._args: Parameters<typeof addMessage>) => {
  if (addMessageShouldThrow) {
    throw new Error("DB write failed");
  }
  return { id: mockMessageId };
});

const getConversationMock = mock((id: string) => {
  return mockExistingConversations[id] ?? null;
});

const messagesInvalidated: string[] = [];

/** Simulated bindings for external-conversation-store mock. */
let mockBindings: Record<
  string,
  { conversationId: string; sourceChannel: string; externalChatId: string }
> = {};

const getBindingByChannelChatMock = mock(
  (sourceChannel: string, externalChatId: string) => {
    const key = `${sourceChannel}:${externalChatId}`;
    return mockBindings[key] ?? null;
  },
);

const upsertOutboundBindingMock = mock(
  (..._args: Parameters<typeof upsertOutboundBinding>) => {},
);

import type {
  addMessage,
  createConversation,
} from "../persistence/conversation-crud.js";
import type { upsertOutboundBinding } from "../persistence/external-conversation-store.js";
import {
  pairDeliveryWithConversation,
  resolveProactiveHomeConversation,
} from "./conversation-pairing.js";
import type { RenderedChannelCopy } from "./rendered-channel-copy.js";
import type { NotificationSignal } from "./signal.js";
import type { ConversationAction, DestinationBindingContext } from "./types.js";

// ── Test helpers ────────────────────────────────────────────────────────

function capturedCreationOptions() {
  const options = createConversationMock.mock.calls[0]?.[0];
  assert(
    options && typeof options === "object",
    "Expected conversation creation options",
  );
  return options;
}

function makeSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-test",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "sess-1",
    sourceEventName: "test.event",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    // Most existing pairing tests pre-date the passive-by-default gate and
    // exercise the conversation-creation path. Default to the opt-in flag so
    // they continue to assert creation semantics; the dedicated passive-gate
    // test below explicitly omits it to cover the new default.
    requiresConversation: true,
    ...overrides,
  };
}

function makeCopy(
  overrides?: Partial<RenderedChannelCopy>,
): RenderedChannelCopy {
  return {
    title: "Test Notification",
    body: "Something happened.",
    ...overrides,
  };
}

describe("pairDeliveryWithConversation", () => {
  beforeAll(async () => {
    const conversation = crud.createConversation("Pairing fixture");
    const message = await crud.addMessage(
      conversation.id,
      "assistant",
      "Fixture",
      { skipIndexing: true },
    );
    const stored = crud.getConversation(conversation.id);
    assert(stored);
    spyOn(sync, "publishConversationMessagesChanged").mockImplementation(
      (id) => {
        messagesInvalidated.push(id);
      },
    );
    spyOn(crud, "createConversation").mockImplementation((...args) => ({
      ...conversation,
      ...createConversationMock(...args),
    }));
    spyOn(crud, "addMessage").mockImplementation(async (...args) => ({
      ...message,
      ...addMessageMock(...args),
    }));
    spyOn(crud, "getConversation").mockImplementation((id) => {
      const row = getConversationMock(id);
      return row ? { ...stored, ...row } : null;
    });
    spyOn(bindings, "getBindingByChannelChat").mockImplementation(
      (channel, chat) => {
        const binding = getBindingByChannelChatMock(channel, chat);
        return binding ? { ...binding, createdAt: 0, updatedAt: 0 } : null;
      },
    );
    spyOn(bindings, "upsertOutboundBinding").mockImplementation(
      upsertOutboundBindingMock,
    );
  });
  afterAll(() => {
    mock.restore();
  });

  beforeEach(() => {
    createConversationMock.mockClear();
    addMessageMock.mockClear();
    messagesInvalidated.length = 0;
    getConversationMock.mockClear();
    getBindingByChannelChatMock.mockClear();
    upsertOutboundBindingMock.mockClear();
    mockConversationId = "conv-001";
    mockMessageId = "msg-001";
    createConversationShouldThrow = false;
    addMessageShouldThrow = false;
    mockExistingConversations = {};
    mockBindings = {};
  });

  // ── start_new_conversation (cadet) ─────────────────────────────────

  test("creates a conversation and message for start_new_conversation strategy", async () => {
    const signal = makeSignal();
    const copy = makeCopy({ conversationTitle: "Alert Thread" });

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBe("conv-001");
    expect(result.messageId).toBe("msg-001");
    expect(result.strategy).toBe("start_new_conversation");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(false);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    expect(addMessageMock).toHaveBeenCalledTimes(1);
    const callArgs = capturedCreationOptions();
    expect(callArgs.conversationType).toBe("standard");
  });

  test("uses conversationTitle for conversation title when available", async () => {
    const signal = makeSignal();
    const copy = makeCopy({ conversationTitle: "Custom Thread Title" });

    await pairDeliveryWithConversation(signal, "cadet", copy);

    // Verify createConversation was called with the thread title
    const callArgs = capturedCreationOptions();
    expect(callArgs.title).toBe("Custom Thread Title");
  });

  test("falls back to copy title when conversationTitle is absent", async () => {
    const signal = makeSignal();
    const copy = makeCopy({ title: "Notification Title" });

    await pairDeliveryWithConversation(signal, "cadet", copy);

    const callArgs = capturedCreationOptions();
    expect(callArgs.title).toBe("Notification Title");
  });

  test("uses conversationSeedMessage for message content when present and sane", async () => {
    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Custom seed message with enough length",
    });

    await pairDeliveryWithConversation(signal, "cadet", copy);

    // addMessage second arg is role, third is content
    const contentArg = addMessageMock.mock.calls[0]![2];
    expect(contentArg).toBe("Custom seed message with enough length");
  });

  test("rejects conversationSeedMessage that is a JSON dump and uses runtime composer", async () => {
    const signal = makeSignal({
      sourceEventName: "schedule.notify",
      contextPayload: { message: "Daily standup" },
    });
    const copy = makeCopy({
      title: "Reminder",
      body: "Daily standup",
      conversationSeedMessage: '{"raw": "json dump payload"}',
    });

    await pairDeliveryWithConversation(signal, "cadet", copy);

    const contentArg = addMessageMock.mock.calls[0]![2];
    // Should NOT be the JSON dump
    expect(contentArg).not.toContain('"raw"');
    // Should be the runtime-composed seed from copy.title/body
    expect(contentArg).toContain("Daily standup");
  });

  test("rejects very short conversationSeedMessage and uses runtime composer", async () => {
    const signal = makeSignal({
      sourceEventName: "schedule.notify",
      contextPayload: { message: "Test" },
    });
    const copy = makeCopy({
      title: "Reminder",
      body: "Test reminder",
      conversationSeedMessage: "Hi",
    });

    await pairDeliveryWithConversation(signal, "cadet", copy);

    const contentArg = addMessageMock.mock.calls[0]![2];
    expect(contentArg).not.toBe("Hi");
    // Runtime composer builds from copy.title/body
    expect(contentArg).toContain("Test reminder");
  });

  test("passes skipIndexing option to addMessage", async () => {
    const signal = makeSignal();
    const copy = makeCopy();

    await pairDeliveryWithConversation(signal, "cadet", copy);

    const optionsArg = addMessageMock.mock.calls[0]![3]!;
    expect(optionsArg.skipIndexing).toBe(true);
  });

  // ── continue_existing_conversation (telegram) ─────────────────────

  test("creates a conversation for continue_existing_conversation without binding context", async () => {
    const signal = makeSignal();
    const copy = makeCopy();

    const result = await pairDeliveryWithConversation(signal, "telegram", copy);

    expect(result.conversationId).toBe("conv-001");
    // A channel delivery writes no row before the send; the broadcaster
    // records the post once the channel acknowledges it.
    expect(result.messageId).toBeNull();
    expect(addMessageMock).not.toHaveBeenCalled();
    expect(result.strategy).toBe("continue_existing_conversation");
    expect(result.createdNewConversation).toBe(true);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    const callArgs = capturedCreationOptions();
    expect(callArgs.conversationType).toBe("background");
  });

  // ── Binding-key reuse (continue_existing + bindingContext) ────────

  test("reuses bound conversation when binding context matches an existing notification conversation", async () => {
    mockExistingConversations["conv-bound"] = {
      id: "conv-bound",
      source: "notification",
      title: "Telegram Thread",
    };
    mockBindings["notification:telegram:chat-123"] = {
      conversationId: "conv-bound",
      sourceChannel: "notification:telegram",
      externalChatId: "chat-123",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Second notification to same chat",
    });
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "telegram",
      externalChatId: "chat-123",
    };

    const result = await pairDeliveryWithConversation(
      signal,
      "telegram",
      copy,
      { bindingContext },
    );

    expect(result.conversationId).toBe("conv-bound");
    expect(result.messageId).toBeNull();
    expect(result.createdNewConversation).toBe(false);
    expect(result.conversationFallbackUsed).toBe(false);
    expect(result.strategy).toBe("continue_existing_conversation");
    // Resolves the existing home; writes nothing before the send.
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
    // Should touch the outbound binding
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
  });

  test("reuses pre-namespace binding via inbound path when namespaced binding is absent", async () => {
    // Simulate a binding created before the notification: prefix was introduced.
    // Un-prefixed bindings are resolved by step 1 (inbound path) which skips
    // the source check and does not upsert a notification-prefixed binding —
    // the conversation is still reused.
    mockExistingConversations["conv-legacy"] = {
      id: "conv-legacy",
      source: "notification",
      title: "Legacy Telegram Thread",
    };
    mockBindings["telegram:chat-legacy"] = {
      conversationId: "conv-legacy",
      sourceChannel: "telegram",
      externalChatId: "chat-legacy",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Delivery to legacy binding",
    });
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "telegram",
      externalChatId: "chat-legacy",
    };

    const result = await pairDeliveryWithConversation(
      signal,
      "telegram",
      copy,
      { bindingContext },
    );

    expect(result.conversationId).toBe("conv-legacy");
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    // Inbound path does not touch outbound bindings — it only reads.
    expect(upsertOutboundBindingMock).not.toHaveBeenCalled();
  });

  test("falls back to new conversation when notification-bound conversation is stale (wrong source) and no inbound binding exists", async () => {
    mockExistingConversations["conv-user-owned"] = {
      id: "conv-user-owned",
      source: "user",
      title: "User Thread",
    };
    mockBindings["notification:slack:C0123ABCDEF"] = {
      conversationId: "conv-user-owned",
      sourceChannel: "notification:slack",
      externalChatId: "C0123ABCDEF",
    };
    // No inbound (un-prefixed) binding — step 1 finds nothing, step 2
    // finds the notification binding but the source check rejects it.

    const signal = makeSignal();
    const copy = makeCopy();
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "C0123ABCDEF",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      bindingContext,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(false);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    // Should upsert the binding for the new conversation
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
    const upsertArgs = upsertOutboundBindingMock.mock.calls[0]![0];
    expect(upsertArgs.conversationId).toBe("conv-001");
    expect(upsertArgs.sourceChannel).toBe("notification:slack");
  });

  test("falls back to new conversation when bound conversation no longer exists", async () => {
    // Binding exists but conversation was deleted
    mockBindings["notification:telegram:chat-456"] = {
      conversationId: "conv-deleted",
      sourceChannel: "notification:telegram",
      externalChatId: "chat-456",
    };

    const signal = makeSignal();
    const copy = makeCopy();
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "telegram",
      externalChatId: "chat-456",
    };

    const result = await pairDeliveryWithConversation(
      signal,
      "telegram",
      copy,
      { bindingContext },
    );

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    // Should upsert the new conversation binding
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
  });

  // ── Inbound conversation continuity ──────────────────────────────

  test("prefers inbound conversation over notification-scoped conversation for reply continuity", async () => {
    // An inbound conversation exists (un-prefixed binding, source: "user")
    // AND a notification conversation exists (prefixed binding, source: "notification").
    // The inbound conversation should win so that the user's replies
    // include the notification in their conversation history.
    mockExistingConversations["conv-inbound"] = {
      id: "conv-inbound",
      source: "user",
      title: "Slack DM",
    };
    mockBindings["slack:D0ASABGUTQR"] = {
      conversationId: "conv-inbound",
      sourceChannel: "slack",
      externalChatId: "D0ASABGUTQR",
    };
    mockExistingConversations["conv-notification"] = {
      id: "conv-notification",
      source: "notification",
      title: "Notification Thread",
    };
    mockBindings["notification:slack:D0ASABGUTQR"] = {
      conversationId: "conv-notification",
      sourceChannel: "notification:slack",
      externalChatId: "D0ASABGUTQR",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "New tweet from @alice - draft reply attached",
    });
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "D0ASABGUTQR",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      bindingContext,
    });

    // Should use the inbound conversation, not the notification one
    expect(result.conversationId).toBe("conv-inbound");
    expect(result.messageId).toBeNull();
    expect(result.createdNewConversation).toBe(false);
    expect(result.conversationFallbackUsed).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
    // Should NOT touch the notification binding — we only read the inbound one
    expect(upsertOutboundBindingMock).not.toHaveBeenCalled();
  });

  test("uses inbound conversation regardless of source field for reply continuity", async () => {
    // The inbound conversation has source: "user" (typical for conversations
    // created by the inbound handler). The notification would normally
    // skip this because effectiveSource is "notification". But the inbound
    // path intentionally skips the source check.
    mockExistingConversations["conv-inbound-user-source"] = {
      id: "conv-inbound-user-source",
      source: "user",
      title: "Slack DM",
    };
    mockBindings["slack:D0CHATID123"] = {
      conversationId: "conv-inbound-user-source",
      sourceChannel: "slack",
      externalChatId: "D0CHATID123",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Your daily briefing is ready",
    });
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "D0CHATID123",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      bindingContext,
    });

    expect(result.conversationId).toBe("conv-inbound-user-source");
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  test("falls back to notification binding when inbound binding points to deleted conversation", async () => {
    // Inbound binding exists but conversation was deleted.
    // Should fall through to notification binding.
    mockBindings["slack:D0STALE"] = {
      conversationId: "conv-deleted-inbound",
      sourceChannel: "slack",
      externalChatId: "D0STALE",
    };
    // conv-deleted-inbound is NOT in mockExistingConversations — getConversation returns null

    mockExistingConversations["conv-notification-fallback"] = {
      id: "conv-notification-fallback",
      source: "notification",
      title: "Notification Thread",
    };
    mockBindings["notification:slack:D0STALE"] = {
      conversationId: "conv-notification-fallback",
      sourceChannel: "notification:slack",
      externalChatId: "D0STALE",
    };

    const signal = makeSignal();
    const copy = makeCopy();
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "D0STALE",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      bindingContext,
    });

    // Inbound conversation is gone — should fall back to notification conversation
    expect(result.conversationId).toBe("conv-notification-fallback");
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
  });

  test("falls through to create new conversation when no inbound and no notification binding exists", async () => {
    // First notification to a channel where user has never messaged.
    // No bindings at all — should create a new conversation.
    const signal = makeSignal();
    const copy = makeCopy();
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "D0BRANDNEW",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      bindingContext,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
    const upsertArgs = upsertOutboundBindingMock.mock.calls[0]![0];
    expect(upsertArgs.sourceChannel).toBe("notification:slack");
    expect(upsertArgs.externalChatId).toBe("D0BRANDNEW");
  });

  test("creates new conversation and upserts binding when no prior binding exists", async () => {
    const signal = makeSignal();
    const copy = makeCopy();
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "C0123ABCDEF",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      bindingContext,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    // Should upsert so future deliveries reuse this conversation
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
    const upsertArgs = upsertOutboundBindingMock.mock.calls[0]![0];
    expect(upsertArgs.conversationId).toBe("conv-001");
    expect(upsertArgs.sourceChannel).toBe("notification:slack");
    expect(upsertArgs.externalChatId).toBe("C0123ABCDEF");
  });

  test("reuse_existing rebinds destination when binding context is present", async () => {
    mockExistingConversations["conv-explicit"] = {
      id: "conv-explicit",
      source: "notification",
      title: "Explicit Thread",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Follow-up to explicit reuse target",
    });
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-explicit",
    };
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "telegram",
      externalChatId: "chat-rebind",
    };

    const result = await pairDeliveryWithConversation(
      signal,
      "telegram",
      copy,
      { conversationAction, bindingContext },
    );

    expect(result.conversationId).toBe("conv-explicit");
    expect(result.createdNewConversation).toBe(false);
    // Should rebind the destination to the reused conversation
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
    const upsertArgs = upsertOutboundBindingMock.mock.calls[0]![0];
    expect(upsertArgs.conversationId).toBe("conv-explicit");
    expect(upsertArgs.sourceChannel).toBe("notification:telegram");
    expect(upsertArgs.externalChatId).toBe("chat-rebind");
  });

  test("reuse_existing fallback rebinds destination when binding context is present", async () => {
    // Target does not exist — falls back to new conversation
    const signal = makeSignal();
    const copy = makeCopy();
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-gone",
    };
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "slack",
      externalChatId: "C9876ZYXWVU",
    };

    const result = await pairDeliveryWithConversation(signal, "slack", copy, {
      conversationAction,
      bindingContext,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(true);
    // Should bind the new conversation to the destination
    expect(upsertOutboundBindingMock).toHaveBeenCalledTimes(1);
    const upsertArgs = upsertOutboundBindingMock.mock.calls[0]![0];
    expect(upsertArgs.conversationId).toBe("conv-001");
    expect(upsertArgs.sourceChannel).toBe("notification:slack");
    expect(upsertArgs.externalChatId).toBe("C9876ZYXWVU");
  });

  test("explicit reuse_existing takes precedence over binding-key reuse", async () => {
    // Both a binding and a reuse_existing target exist — reuse_existing wins
    mockExistingConversations["conv-explicit"] = {
      id: "conv-explicit",
      source: "notification",
      title: "Explicit Thread",
    };
    mockExistingConversations["conv-bound"] = {
      id: "conv-bound",
      source: "notification",
      title: "Bound Thread",
    };
    mockBindings["notification:telegram:chat-789"] = {
      conversationId: "conv-bound",
      sourceChannel: "notification:telegram",
      externalChatId: "chat-789",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Message for explicit reuse target",
    });
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-explicit",
    };
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "telegram",
      externalChatId: "chat-789",
    };

    const result = await pairDeliveryWithConversation(
      signal,
      "telegram",
      copy,
      { conversationAction, bindingContext },
    );

    // Should use the explicit target, not the binding
    expect(result.conversationId).toBe("conv-explicit");
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    // Binding lookup should not even be attempted since reuse_existing matched first
    expect(getBindingByChannelChatMock).not.toHaveBeenCalled();
  });

  test("binding context does not trigger reuse for start_new_conversation channels", async () => {
    // cadet uses start_new_conversation — binding context should be ignored for reuse
    mockExistingConversations["conv-bound-cadet"] = {
      id: "conv-bound-cadet",
      source: "notification",
      title: "Cadet Thread",
    };
    mockBindings["notification:cadet:device-1"] = {
      conversationId: "conv-bound-cadet",
      sourceChannel: "notification:cadet",
      externalChatId: "device-1",
    };

    const signal = makeSignal();
    const copy = makeCopy();
    const bindingContext: DestinationBindingContext = {
      sourceChannel: "cadet",
      externalChatId: "device-1",
    };

    const result = await pairDeliveryWithConversation(signal, "cadet", copy, {
      bindingContext,
    });

    // Should still create a new conversation — cadet is start_new_conversation
    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    // Binding lookup should not be called for non-continue_existing channels
    expect(getBindingByChannelChatMock).not.toHaveBeenCalled();
  });

  // ── Passive default: cadet no-creates without opt-in ─────────────

  test("passive cadet signal does not create a conversation or message", async () => {
    const signal = makeSignal({ requiresConversation: undefined });
    const copy = makeCopy();

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBeNull();
    expect(result.messageId).toBeNull();
    expect(result.strategy).toBe("start_new_conversation");
    expect(result.createdNewConversation).toBe(false);
    expect(result.conversationFallbackUsed).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  test("passive cadet signal suppresses even when decision engine says reuse_existing", async () => {
    mockExistingConversations["conv-explicit-passive"] = {
      id: "conv-explicit-passive",
      source: "notification",
      title: "Existing",
    };
    const signal = makeSignal({ requiresConversation: undefined });
    const copy = makeCopy();
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-explicit-passive",
    };

    const result = await pairDeliveryWithConversation(signal, "cadet", copy, {
      conversationAction,
    });

    expect(result.conversationId).toBeNull();
    expect(result.messageId).toBeNull();
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  // ── Passive default: body appended to the producing conversation ───
  //
  // The notification inbox points "Go to Conversation" at `sourceContextId`, so the
  // body has to land there for that button to open something that contains
  // the notification the user tapped.

  test("assistant reply keeps the source conversation without appending its preview", async () => {
    mockExistingConversations["conv-user-chat"] = {
      id: "conv-user-chat",
      source: "user",
      title: "An ordinary chat",
    };
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceContextId: "conv-user-chat",
      sourceEventName: "chat.assistant_reply",
    });

    const result = await pairDeliveryWithConversation(
      signal,
      "cadet",
      makeCopy({ body: "A short push preview…" }),
    );

    expect(result.conversationId).toBe("conv-user-chat");
    expect(result.messageId).toBeNull();
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
    expect(messagesInvalidated).toEqual([]);
  });

  test("explicit background result keeps its persisted result without another preview row", async () => {
    mockExistingConversations["conv-user-chat"] = {
      id: "conv-user-chat",
      source: "user",
      title: "An ordinary chat",
    };
    const result = await pairDeliveryWithConversation(
      makeSignal({
        requiresConversation: undefined,
        sourceContextId: "task-1",
        sourceEventName: "activity.complete",
        contextPayload: {
          completion: {
            workId: "task-1",
            conversationId: "conv-user-chat",
            recipientPrincipalId: "principal-1",
            owner: "parent_continuation",
          },
        },
      }),
      "cadet",
      makeCopy({ body: "The report is ready." }),
    );

    expect(result.conversationId).toBe("conv-user-chat");
    expect(result.messageId).toBeNull();
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  test("a missing declared completion conversation does not fall back to unrelated source content", async () => {
    mockExistingConversations["conv-source"] = {
      id: "conv-source",
      source: "user",
      title: "Another chat",
    };
    const result = await pairDeliveryWithConversation(
      makeSignal({
        requiresConversation: undefined,
        sourceContextId: "conv-source",
        sourceEventName: "activity.complete",
        contextPayload: {
          completion: {
            workId: "task-1",
            conversationId: "conv-missing",
            recipientPrincipalId: "principal-1",
            owner: "parent_continuation",
          },
        },
      }),
      "cadet",
      makeCopy({ body: "The report is ready." }),
    );

    expect(result.conversationId).toBeNull();
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  test("passive cadet signal appends the body to the producing conversation", async () => {
    mockExistingConversations["conv-producer"] = {
      id: "conv-producer",
      source: "schedule",
      title: "Daily Briefing Delivery",
    };
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceContextId: "conv-producer",
    });
    const copy = makeCopy({ body: "Daily Briefing for Tuesday." });

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBe("conv-producer");
    expect(result.messageId).toBe("msg-001");
    expect(result.createdNewConversation).toBe(false);
    expect(result.conversationFallbackUsed).toBe(false);
    // Appending must never mint a sidebar entry.
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).toHaveBeenCalledTimes(1);
    const [conversationId, role] = addMessageMock.mock.calls[0]!;
    expect(conversationId).toBe("conv-producer");
    expect(role).toBe("assistant");
    // `addMessage` publishes the metadata tag alone, so a client holding this
    // conversation open needs the messages tag to refetch the transcript.
    expect(messagesInvalidated).toContain("conv-producer");
  });

  test("appends for a foreground producer the notification inbox will not mirror", async () => {
    // `resolveNotificationInboxMirror` declines a signal that is neither
    // `assistant_tool`, nor flagged async-background, nor produced by a
    // background-typed conversation, so no card is written for this one. The
    // append is deliberately not gated on that: the cadet banner still
    // deep-links to this conversation, and the client suppresses the banner
    // entirely when the user is already viewing it, leaving the transcript as
    // the only place the notification can land.
    mockExistingConversations["conv-foreground"] = {
      id: "conv-foreground",
      source: "user",
      title: "An ordinary chat",
    };
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceChannel: "plugin",
      sourceContextId: "conv-foreground",
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const copy = makeCopy({ body: "Something you asked to watch changed." });

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBe("conv-foreground");
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).toHaveBeenCalledTimes(1);
    expect(messagesInvalidated).toContain("conv-foreground");
  });

  test("appended notification body skips indexing", async () => {
    mockExistingConversations["conv-producer"] = {
      id: "conv-producer",
      source: "schedule",
      title: null,
    };
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceContextId: "conv-producer",
    });

    await pairDeliveryWithConversation(signal, "cadet", makeCopy());

    const options = addMessageMock.mock.calls[0]![3]!;
    expect(options.skipIndexing).toBe(true);
  });

  test("passive cadet signal appends regardless of the producing conversation's source", async () => {
    // The reuse_existing branch requires a source match; appending to the
    // producing conversation does not, since the row already exists and the
    // feed links to it either way.
    mockExistingConversations["conv-producer"] = {
      id: "conv-producer",
      source: "user",
      title: null,
    };
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceContextId: "conv-producer",
      conversationMetadata: { source: "notification" },
    });

    const result = await pairDeliveryWithConversation(
      signal,
      "cadet",
      makeCopy(),
    );

    expect(result.conversationId).toBe("conv-producer");
    expect(createConversationMock).not.toHaveBeenCalled();
  });

  test("passive cadet signal with a sentinel sourceContextId appends nothing", async () => {
    // Producers pass job ids, call session ids and `access-req-*` strings
    // here. Those resolve to no row, which matches the feed hiding the button.
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceContextId: "job-1234",
    });

    const result = await pairDeliveryWithConversation(
      signal,
      "cadet",
      makeCopy(),
    );

    expect(result.conversationId).toBeNull();
    expect(result.messageId).toBeNull();
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  test("passive cadet signal appends to the producer, not the reuse_existing target", async () => {
    mockExistingConversations["conv-producer"] = {
      id: "conv-producer",
      source: "schedule",
      title: null,
    };
    mockExistingConversations["conv-hinted"] = {
      id: "conv-hinted",
      source: "notification",
      title: null,
    };
    const signal = makeSignal({
      requiresConversation: undefined,
      sourceContextId: "conv-producer",
    });
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-hinted",
    };

    const result = await pairDeliveryWithConversation(
      signal,
      "cadet",
      makeCopy(),
      { conversationAction },
    );

    expect(result.conversationId).toBe("conv-producer");
    expect(addMessageMock).toHaveBeenCalledTimes(1);
    expect(addMessageMock.mock.calls[0]![0]).toBe("conv-producer");
  });

  // ── conversationMetadata.conversationType override ─────────────────

  test("uses conversationMetadata.conversationType when set, overriding channel strategy", async () => {
    const signal = makeSignal({
      conversationMetadata: {
        source: "heartbeat",
        groupId: "system:background",
        conversationType: "background",
      },
    });
    const copy = makeCopy({ conversationTitle: "Heartbeat Alert" });

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBe("conv-001");
    expect(result.strategy).toBe("start_new_conversation");
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    const callArgs = capturedCreationOptions();
    // cadet channel normally yields "standard", but the metadata override wins
    expect(callArgs.conversationType).toBe("background");
  });

  test("falls back to channel strategy when conversationMetadata.conversationType is not set", async () => {
    const signal = makeSignal({
      conversationMetadata: {
        source: "scheduler",
        groupId: "group-1",
      },
    });
    const copy = makeCopy();

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBe("conv-001");
    expect(createConversationMock).toHaveBeenCalledTimes(1);
    const callArgs = capturedCreationOptions();
    // No override — cadet (start_new_conversation) defaults to "standard"
    expect(callArgs.conversationType).toBe("standard");
  });

  // ── not_deliverable (voice) ───────────────────────────────────────

  test("returns null conversationId and messageId for not_deliverable strategy", async () => {
    const signal = makeSignal();
    const copy = makeCopy();

    // Voice has the not_deliverable strategy.
    const result = await pairDeliveryWithConversation(signal, "phone", copy);

    expect(result.conversationId).toBeNull();
    expect(result.messageId).toBeNull();
    expect(result.strategy).toBe("not_deliverable");
    expect(result.createdNewConversation).toBe(false);
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).not.toHaveBeenCalled();
  });

  // ── Thread reuse (reuse_existing) ─────────────────────────────────

  test("reuses existing conversation when conversationAction is reuse_existing and target is valid", async () => {
    mockExistingConversations["conv-existing"] = {
      id: "conv-existing",
      source: "notification",
      title: "Previous Thread",
    };

    const signal = makeSignal();
    const copy = makeCopy({
      conversationSeedMessage: "Follow-up notification message content",
    });
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-existing",
    };

    const result = await pairDeliveryWithConversation(signal, "cadet", copy, {
      conversationAction,
    });

    expect(result.conversationId).toBe("conv-existing");
    expect(result.messageId).toBe("msg-001");
    expect(result.createdNewConversation).toBe(false);
    expect(result.conversationFallbackUsed).toBe(false);
    // Should NOT have created a new conversation — only addMessage should be called
    expect(createConversationMock).not.toHaveBeenCalled();
    expect(addMessageMock).toHaveBeenCalledTimes(1);
    // Verify addMessage was called with the existing conversation ID
    expect(addMessageMock.mock.calls[0]![0]).toBe("conv-existing");
  });

  test("falls back to new conversation when reuse target does not exist", async () => {
    // No existing conversations — target is stale/invalid
    const signal = makeSignal();
    const copy = makeCopy();
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-nonexistent",
    };

    const result = await pairDeliveryWithConversation(signal, "cadet", copy, {
      conversationAction,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.messageId).toBe("msg-001");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(true);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
  });

  test("falls back to new conversation when reuse target has wrong source", async () => {
    // Conversation exists but was created by user, not notification
    mockExistingConversations["conv-user"] = {
      id: "conv-user",
      source: "user",
      title: "User Thread",
    };

    const signal = makeSignal();
    const copy = makeCopy();
    const conversationAction: ConversationAction = {
      action: "reuse_existing",
      conversationId: "conv-user",
    };

    const result = await pairDeliveryWithConversation(signal, "cadet", copy, {
      conversationAction,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(true);
  });

  test("creates new conversation when conversationAction is start_new", async () => {
    const signal = makeSignal();
    const copy = makeCopy();
    const conversationAction: ConversationAction = { action: "start_new" };

    const result = await pairDeliveryWithConversation(signal, "cadet", copy, {
      conversationAction,
    });

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(false);
    expect(createConversationMock).toHaveBeenCalledTimes(1);
  });

  test("creates new conversation when conversationAction is undefined (default)", async () => {
    const signal = makeSignal();
    const copy = makeCopy();

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBe("conv-001");
    expect(result.createdNewConversation).toBe(true);
    expect(result.conversationFallbackUsed).toBe(false);
  });

  // ── Error resilience ──────────────────────────────────────────────

  test("catches createConversation errors and returns null IDs without throwing", async () => {
    createConversationShouldThrow = true;
    const signal = makeSignal();
    const copy = makeCopy();

    // Should not throw
    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBeNull();
    expect(result.messageId).toBeNull();
    // Strategy should still be resolved from the policy registry
    expect(result.strategy).toBe("start_new_conversation");
    expect(result.createdNewConversation).toBe(false);
  });

  test("catches addMessage errors and returns null IDs without throwing", async () => {
    addMessageShouldThrow = true;
    const signal = makeSignal();
    const copy = makeCopy();

    const result = await pairDeliveryWithConversation(signal, "cadet", copy);

    expect(result.conversationId).toBeNull();
    expect(result.messageId).toBeNull();
    expect(result.strategy).toBe("start_new_conversation");
  });

  test("error in pairing does not break the pipeline (no throw)", async () => {
    createConversationShouldThrow = true;

    // Calling multiple times should all succeed without throwing
    for (let i = 0; i < 3; i++) {
      const result = await pairDeliveryWithConversation(
        makeSignal({ signalId: `sig-${i}` }),
        "cadet",
        makeCopy(),
      );
      expect(result.conversationId).toBeNull();
    }
  });
  // ── Guardian delivery projections (channel cards pair nothing) ────

  test.each(["slack", "telegram", "discord"])(
    "a guardian card delivered to a channel pairs no conversation",
    async (channel) => {
      const signal = makeSignal({
        sourceEventName: "guardian.question",
        contextPayload: { requestKind: "tool_approval", requestId: "req-1" },
      });

      const result = await pairDeliveryWithConversation(
        signal,
        channel,
        makeCopy(),
      );

      expect(result.conversationId).toBeNull();
      expect(result.messageId).toBeNull();
      expect(createConversationMock).not.toHaveBeenCalled();
      expect(addMessageMock).not.toHaveBeenCalled();
    },
  );

  test("an access-request card delivered to a channel pairs no conversation", async () => {
    const signal = makeSignal({
      sourceEventName: "ingress.access_request",
      contextPayload: { requestId: "req-a" },
    });

    const result = await pairDeliveryWithConversation(
      signal,
      "telegram",
      makeCopy(),
    );

    expect(result.conversationId).toBeNull();
    expect(createConversationMock).not.toHaveBeenCalled();
  });

  test("the cadet delivery of a guardian card still pairs its conversation", async () => {
    const signal = makeSignal({
      sourceEventName: "guardian.question",
      contextPayload: { requestKind: "tool_approval", requestId: "req-1" },
    });

    const result = await pairDeliveryWithConversation(
      signal,
      "cadet",
      makeCopy(),
    );

    expect(result.conversationId).toBe("conv-001");
    expect(result.messageId).toBe("msg-001");
  });
});

/**
 * Regression tests for guardian-card cadet destination routing (LUM-2870).
 *
 * Two unrelated guardian requests must never share a cadet conversation:
 * un-pinned requests are forced to `start_new` by the decision engine's
 * guardian-request affinity guard (overriding any LLM `reuse_existing`
 * choice), so each request pairs with its own fresh conversation; pinned
 * requests land in their originating conversation via the affinity hint.
 */

describe("guardian cadet destination pinning", () => {
  function makeSignal(
    overrides?: Partial<NotificationSignal>,
  ): NotificationSignal {
    return {
      signalId: `sig-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      sourceChannel: "slack",
      sourceContextId: "ctx-1",
      sourceEventName: "guardian.question",
      contextPayload: {},
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      requiresConversation: true,
      ...overrides,
    };
  }

  function makeLlmDecisionReusing(
    conversationId: string,
  ): NotificationDecision {
    return {
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "llm chose reuse",
      renderedCopy: {
        cadet: { title: "Approval needed", body: "Please decide." },
      },
      conversationActions: {
        cadet: { action: "reuse_existing", conversationId },
      },
      dedupeKey: "test-key",
      confidence: 0.9,
      fallbackUsed: false,
    };
  }

  /** Run a signal's decision through the guard and pair the cadet delivery. */
  async function routeCadetDelivery(
    signal: NotificationSignal,
    decision: NotificationDecision,
  ) {
    const guarded = enforceGuardianRequestConversationAffinity(
      decision,
      signal,
    );
    const conversationAction = guarded.conversationActions?.cadet;
    return pairDeliveryWithConversation(
      signal,
      "cadet",
      guarded.renderedCopy.cadet!,
      { conversationAction },
    );
  }

  beforeEach(() => {
    // Seed the two conversations the LLM decisions reference, for real.
    crud.ensureConversationExists("conv-catchall", "cadet");
    crud.ensureConversationExists("conv-origin", "cadet");
  });

  test("two unrelated un-pinned guardian requests land in two different conversations", async () => {
    // Both decisions simulate the LLM steering to the same catch-all.
    const accessRequest = makeSignal({
      sourceEventName: "ingress.access_request",
      contextPayload: { requestId: "access-req-1" },
    });
    const toolGrant = makeSignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "tool-grant-1",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const first = await routeCadetDelivery(
      accessRequest,
      makeLlmDecisionReusing("conv-catchall"),
    );
    const second = await routeCadetDelivery(
      toolGrant,
      makeLlmDecisionReusing("conv-catchall"),
    );

    expect(first.conversationId).toBeTruthy();
    expect(second.conversationId).toBeTruthy();
    expect(first.conversationId).not.toBe(second.conversationId);
    expect(first.createdNewConversation).toBe(true);
    expect(second.createdNewConversation).toBe(true);
    // The catch-all never receives either card.
    expect(crud.getMessages("conv-catchall")).toHaveLength(0);
  });

  test("a pinned guardian request lands in its originating conversation", async () => {
    const pinned = makeSignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "tool-approval-1",
        requestKind: "tool_approval",
        toolName: "bash",
      },
      conversationAffinityHint: { cadet: "conv-origin" },
      conversationMetadata: { source: "user" },
    });

    // With a hint the guard is a no-op; affinity enforcement (exercised in
    // decision-engine tests) rewrites the action to reuse the pinned target.
    const guarded = enforceGuardianRequestConversationAffinity(
      makeLlmDecisionReusing("conv-catchall"),
      pinned,
    );
    expect(guarded.conversationActions?.cadet).toEqual({
      action: "reuse_existing",
      conversationId: "conv-catchall",
    });

    const pairing = await pairDeliveryWithConversation(
      pinned,
      "cadet",
      guarded.renderedCopy.cadet!,
      {
        conversationAction: {
          action: "reuse_existing",
          conversationId: "conv-origin",
        },
      },
    );

    expect(pairing.conversationId).toBe("conv-origin");
    expect(pairing.createdNewConversation).toBe(false);
    expect(crud.getMessages("conv-origin")).toHaveLength(1);
  });
});

// A proactive post into a thread must be recorded in the conversation the
// thread's replies resolve to, so the record and the replies meet. These
// cases run the real resolvers against the test workspace's database, so
// the home and the reply's resolution are compared, not restated. The sync
// publisher is observed, since a conversation minted here has to reach the
// conversation list on its own.

const listChanged = mock((_reason: string) => {});
const homeParams = {
  source: "notification",
  conversationType: "background" as const,
  title: "Messages to a chat",
};

describe("a post into a thread lives where the thread's replies arrive", () => {
  beforeAll(() => {
    spyOn(sync, "publishConversationListChanged").mockImplementation(
      listChanged,
    );
  });
  beforeEach(() => {
    listChanged.mockClear();
  });
  afterAll(() => {
    mock.restore();
  });

  test("telegram topic: the topic's own conversation, minted and announced when absent, found afterwards", async () => {
    const home = await resolveProactiveHomeConversation({
      ...homeParams,
      sourceChannel: "telegram",
      externalChatId: "555000111",
      threadId: "42",
    });
    expect(home.createdNewConversation).toBe(true);
    expect(listChanged).toHaveBeenCalledTimes(1);
    expect(listChanged).toHaveBeenCalledWith("created");

    const reply = resolveInboundConversation("telegram", "555000111", "42");
    expect(reply.conversationId).toBe(home.conversationId);

    listChanged.mockClear();
    const again = await resolveProactiveHomeConversation({
      ...homeParams,
      sourceChannel: "telegram",
      externalChatId: "555000111",
      threadId: "42",
    });
    expect(again).toEqual({
      conversationId: home.conversationId,
      createdNewConversation: false,
    });
    expect(listChanged).not.toHaveBeenCalled();
  });

  test("slack thread with a conversation of its own: that conversation, never the flat channel's", async () => {
    const flat = getOrCreateConversation(
      buildScopedConversationKey("slack", "C0THREADED"),
    );
    const threaded = getOrCreateConversation(
      buildScopedConversationKey("slack", "C0THREADED", "1700000000.000500"),
    );
    const home = await resolveProactiveHomeConversation({
      ...homeParams,
      sourceChannel: "slack",
      externalChatId: "C0THREADED",
      threadId: "1700000000.000500",
    });
    expect(home.conversationId).toBe(threaded.conversationId);
    expect(home.conversationId).not.toBe(flat.conversationId);
    expect(listChanged).not.toHaveBeenCalled();
  });

  test("a thread-less delivery keeps the chat-level home", async () => {
    const first = await resolveProactiveHomeConversation({
      ...homeParams,
      sourceChannel: "telegram",
      externalChatId: "555000222",
    });
    const second = await resolveProactiveHomeConversation({
      ...homeParams,
      sourceChannel: "telegram",
      externalChatId: "555000222",
    });
    expect(first.createdNewConversation).toBe(true);
    expect(listChanged).toHaveBeenCalledTimes(1);
    expect(second).toEqual({
      conversationId: first.conversationId,
      createdNewConversation: false,
    });
    const topic = await resolveProactiveHomeConversation({
      ...homeParams,
      sourceChannel: "telegram",
      externalChatId: "555000222",
      threadId: "7",
    });
    expect(topic.conversationId).not.toBe(first.conversationId);
  });
});
