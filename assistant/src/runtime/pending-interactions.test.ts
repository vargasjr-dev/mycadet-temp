/**
 * Unit tests for host_transfer message types and pending interaction
 * registration.
 *
 * Verifies:
 * - HostTransferRequestEvent and HostTransferCancelEvent are part of AssistantEvent
 * - "host_transfer" is a valid PendingInteraction kind
 * - host_transfer interactions survive removeByConversation (not auto-denied)
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type {
  HostTransferCancelEvent,
  HostTransferRequestEvent,
} from "../api/events/host-transfer.js";
import type { AssistantEvent } from "../api/index.js";
import * as pendingInteractions from "./pending-interactions.js";
import { afterAll, mock } from "bun:test";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { eq } from "drizzle-orm";
import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { handleChannelInbound } from "../__tests__/helpers/channel-test-adapter.js";
import { seedContactChannel } from "../__tests__/helpers/seed-contact-channel.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import * as deliveryChannels from "../persistence/delivery-channels.js";
import { resetTestTables } from "../persistence/raw-query.js";
import { attachments } from "../persistence/schema/conversations.js";
import { conversationAttentionEvents } from "../persistence/schema/notifications.js";

// ---------------------------------------------------------------------------
// Message type compilation checks
// ---------------------------------------------------------------------------

describe("HostTransfer message types", () => {
  test("host_transfer to_host request is assignable to AssistantEvent", () => {
    const msg: HostTransferRequestEvent = {
      type: "host_transfer_request",
      requestId: "req-1",
      conversationId: "conv-1",
      direction: "to_host",
      transferId: "xfer-1",
      destPath: "/tmp/file.txt",
      sizeBytes: 1024,
      sha256: "abc123",
      overwrite: false,
    };
    const _sm: AssistantEvent = msg;
    expect(_sm.type).toBe("host_transfer_request");
  });

  test("host_transfer to_sandbox request is assignable to AssistantEvent", () => {
    const msg: HostTransferRequestEvent = {
      type: "host_transfer_request",
      requestId: "req-2",
      conversationId: "conv-1",
      direction: "to_sandbox",
      transferId: "xfer-2",
      sourcePath: "/home/user/file.txt",
    };
    const _sm: AssistantEvent = msg;
    expect(_sm.type).toBe("host_transfer_request");
  });

  test("HostTransferCancelEvent is assignable to AssistantEvent", () => {
    const msg: HostTransferCancelEvent = {
      type: "host_transfer_cancel",
      requestId: "req-3",
      conversationId: "conv-1",
    };
    const _sm: AssistantEvent = msg;
    expect(_sm.type).toBe("host_transfer_cancel");
  });

  test("HostTransferRequestEvent union covers both directions", () => {
    const toHost: HostTransferRequestEvent = {
      type: "host_transfer_request",
      requestId: "req-4",
      conversationId: "conv-1",
      direction: "to_host",
      transferId: "xfer-3",
      destPath: "/tmp/out.bin",
      sizeBytes: 512,
      sha256: "def456",
      overwrite: true,
    };
    const toSandbox: HostTransferRequestEvent = {
      type: "host_transfer_request",
      requestId: "req-5",
      conversationId: "conv-1",
      direction: "to_sandbox",
      transferId: "xfer-4",
      sourcePath: "/data/input.csv",
    };
    expect(toHost.direction).toBe("to_host");
    expect(toSandbox.direction).toBe("to_sandbox");
  });
});

// ---------------------------------------------------------------------------
// Pending interaction registration
// ---------------------------------------------------------------------------

describe("host_transfer pending interactions", () => {
  beforeEach(() => {
    pendingInteractions.clear();
  });

  test("host_transfer can be registered as a pending interaction", () => {
    pendingInteractions.register("req-1", {
      conversationId: "conv-1",
      kind: "host_transfer",
    });

    const interaction = pendingInteractions.get("req-1");
    expect(interaction).toBeDefined();
    expect(interaction!.kind).toBe("host_transfer");
    expect(interaction!.conversationId).toBe("conv-1");
  });

  test("host_transfer interactions survive removeByConversation", () => {
    // Register a confirmation (should be removed) and a host_transfer (should survive)
    pendingInteractions.register("confirm-1", {
      conversationId: "conv-1",
      kind: "confirmation",
    });
    pendingInteractions.register("transfer-1", {
      conversationId: "conv-1",
      kind: "host_transfer",
    });

    pendingInteractions.removeByConversation("conv-1");

    // Confirmation should be gone
    expect(pendingInteractions.get("confirm-1")).toBeUndefined();
    // host_transfer should survive
    expect(pendingInteractions.get("transfer-1")).toBeDefined();
    expect(pendingInteractions.get("transfer-1")!.kind).toBe("host_transfer");
  });

  test("host_transfer interactions can be resolved", () => {
    pendingInteractions.register("req-1", {
      conversationId: "conv-1",
      kind: "host_transfer",
    });

    const resolved = pendingInteractions.resolvePendingInteraction("req-1");
    expect(resolved).toBeDefined();
    expect(resolved!.kind).toBe("host_transfer");

    // After resolve, it should be gone
    expect(pendingInteractions.get("req-1")).toBeUndefined();
  });
});





process.env.DISABLE_HTTP_AUTH = "true";

const _conversationMocks = new Map<string, unknown>();

// ---------------------------------------------------------------------------
// Test isolation: in-memory SQLite via temp directory
// ---------------------------------------------------------------------------

// Mock render to return the raw content as text



await initializeDb();

afterAll(() => {
  resetDbForTesting();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resetTables(): void {
  resetTestTables(
    "conversation_attention_events",
    "conversation_assistant_attention_state",
    "conversation_keys",
    "message_runs",
    "channel_inbound_events",
    "messages",
    "conversations",
    "contact_channels",
    "contacts",
  );
  deliveryChannels.resetAllRunDeliveryClaims();
  pendingInteractions.clear();
}

function ensureTestContact(): void {
  seedContactChannel({
    sourceChannel: "telegram",
    externalUserId: "telegram-user-default",
    displayName: "Test User",
    status: "active",
    policy: "allow",
  });
}

const TEST_BEARER_TOKEN = "token";

function makeInboundRequest(overrides: Record<string, unknown> = {}): Request {
  const body = {
    sourceChannel: "telegram",
    interface: "telegram",
    conversationExternalId: "chat-123",
    actorExternalId: "telegram-user-default",
    externalMessageId: `msg-${Date.now()}-${Math.random()}`,
    content: "hello",
    replyCallbackUrl: "https://gateway.test/deliver",
    ...overrides,
  };
  return new Request("http://localhost/channels/inbound", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Origin": TEST_BEARER_TOKEN,
    },
    body: JSON.stringify(body),
  });
}

const noopProcessMessage = mock(async () => ({ messageId: "msg-1" }));

function getAttentionEvents(conversationId: string) {
  const db = getDb();
  return db
    .select()
    .from(conversationAttentionEvents)
    .where(eq(conversationAttentionEvents.conversationId, conversationId))
    .all();
}

beforeEach(() => {
  resetTables();
  ensureTestContact();
  noopProcessMessage.mockClear();
});

// ═══════════════════════════════════════════════════════════════════════════
// Telegram inbound messages record inferred seen signals
// ═══════════════════════════════════════════════════════════════════════════

describe("Telegram inbound message seen signals", () => {
  test("records inferred seen signal for non-duplicate text message", async () => {
    const req = makeInboundRequest({ content: "Hello there!" });

    const res = await handleChannelInbound(
      req,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(body.accepted).toBe(true);
    expect(body.duplicate).toBe(false);

    // Find the conversation ID from inbound events
    const db = getDb();
    const inboundEvents = db.$client
      .prepare<
        { conversation_id: string },
        []
      >("SELECT conversation_id FROM channel_inbound_events")
      .all();
    expect(inboundEvents.length).toBeGreaterThan(0);

    const conversationId = inboundEvents[0].conversation_id;
    const events = getAttentionEvents(conversationId);

    expect(events.length).toBe(1);
    expect(events[0].signalType).toBe("telegram_inbound_message");
    expect(events[0].confidence).toBe("inferred");
    expect(events[0].sourceChannel).toBe("telegram");
    expect(events[0].source).toBe("inbound-message-handler");
    expect(events[0].evidenceText).toBe("User sent message: 'Hello there!'");
  });

  test("records inferred seen signal for media attachment without text", async () => {
    // Insert a fake attachment directly so the handler's validation passes
    const db = getDb();
    const attachmentId = `att-${Date.now()}`;
    db.insert(attachments)
      .values({
        id: attachmentId,
        originalFilename: "photo.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 1024,
        kind: "base64",
        dataBase64: "dGVzdA==",
        createdAt: Date.now(),
      })
      .run();

    const req = makeInboundRequest({
      content: "",
      attachmentIds: [attachmentId],
    });

    const res = await handleChannelInbound(
      req,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(body.accepted).toBe(true);
    expect(body.duplicate).toBe(false);

    const inboundEvents2 = db.$client
      .prepare<
        { conversation_id: string },
        []
      >("SELECT conversation_id FROM channel_inbound_events")
      .all();
    const conversationId = inboundEvents2[0].conversation_id;
    const events = getAttentionEvents(conversationId);

    expect(events.length).toBe(1);
    expect(events[0].signalType).toBe("telegram_inbound_message");
    expect(events[0].evidenceText).toBe("User sent media attachment");
  });

  test("evidence text is correctly truncated for long messages", async () => {
    const longMessage = "A".repeat(120);
    const req = makeInboundRequest({ content: longMessage });

    const res = await handleChannelInbound(
      req,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(body.accepted).toBe(true);
    expect(body.duplicate).toBe(false);

    const db = getDb();
    const inboundEvents = db.$client
      .prepare<
        { conversation_id: string },
        []
      >("SELECT conversation_id FROM channel_inbound_events")
      .all();
    const conversationId = inboundEvents[0].conversation_id;
    const events = getAttentionEvents(conversationId);

    expect(events.length).toBe(1);
    // 80 chars of 'A' + '...'
    const expectedPreview = "A".repeat(80) + "...";
    expect(events[0].evidenceText).toBe(
      `User sent message: '${expectedPreview}'`,
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Telegram callbacks record inferred seen signals
// ═══════════════════════════════════════════════════════════════════════════

describe("Telegram callback seen signals", () => {
  test("records inferred seen signal for handled callback", async () => {
    // First, send a regular message to establish the conversation
    const initReq = makeInboundRequest({ content: "init" });
    await handleChannelInbound(initReq, noopProcessMessage, TEST_BEARER_TOKEN);

    const db = getDb();
    const inboundEvents = db.$client
      .prepare<
        { conversation_id: string },
        []
      >("SELECT conversation_id FROM channel_inbound_events")
      .all();
    const conversationId = inboundEvents[0].conversation_id;

    // Register a pending interaction so the approval interception handles it
    const handleConfirmationResponse = mock(() => {});
    const _mockSession = asConversation({
      handleConfirmationResponse,
      ensureActorScopedHistory: async () => {},
    });
    _conversationMocks.set(conversationId, _mockSession);
    pendingInteractions.register("req-cb-test", {
      conversationId,
      kind: "confirmation",
      confirmationDetails: {
        toolName: "shell",
        input: { command: "echo hello" },
        riskLevel: "high",
        allowlistOptions: [
          {
            label: "echo hello",
            description: "echo hello",
            pattern: "echo hello",
          },
        ],
        scopeOptions: [{ label: "everywhere", scope: "everywhere" }],
      },
    });

    // Create a guardian binding (via contacts) so approval can be handled
    const { createGuardianBinding } =
      await import("../__tests__/helpers/create-guardian-binding.js");
    createGuardianBinding({
      channel: "telegram",
      guardianExternalUserId: "telegram-user-default",
      guardianDeliveryChatId: "chat-123",
      guardianPrincipalId: "telegram-user-default",
    });

    // Clear attention events from the init message
    db.delete(conversationAttentionEvents).run();

    // Send callback data that matches the pending approval
    const cbReq = makeInboundRequest({
      content: "approve",
      callbackData: "apr:req-cb-test:approve_once",
    });

    const res = await handleChannelInbound(
      cbReq,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(body.accepted).toBe(true);
    expect(body.approval).toBeDefined();

    const events = getAttentionEvents(conversationId);
    expect(events.length).toBe(1);
    expect(events[0].signalType).toBe("telegram_callback");
    expect(events[0].confidence).toBe("inferred");
    expect(events[0].sourceChannel).toBe("telegram");
    expect(events[0].source).toBe("inbound-message-handler");
    expect(events[0].evidenceText).toContain(
      "User tapped callback: 'apr:req-cb-test:approve_once'",
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Duplicate events do NOT produce duplicate seen signals
// ═══════════════════════════════════════════════════════════════════════════

describe("duplicate event deduplication", () => {
  test("duplicate Telegram message does not record a second seen signal", async () => {
    const fixedMessageId = `msg-dedup-${Date.now()}`;

    // First (non-duplicate) message
    const req1 = makeInboundRequest({
      content: "first message",
      externalMessageId: fixedMessageId,
    });
    const res1 = await handleChannelInbound(
      req1,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body1 = jsonObjectSchema.parse(await res1.json());
    expect(body1.duplicate).toBe(false);

    // Same externalMessageId => duplicate
    const req2 = makeInboundRequest({
      content: "first message",
      externalMessageId: fixedMessageId,
    });
    const res2 = await handleChannelInbound(
      req2,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body2 = jsonObjectSchema.parse(await res2.json());
    expect(body2.duplicate).toBe(true);

    // Only one attention event should exist
    const db = getDb();
    const inboundEvents = db.$client
      .prepare<
        { conversation_id: string },
        []
      >("SELECT conversation_id FROM channel_inbound_events")
      .all();
    const conversationId = inboundEvents[0].conversation_id;
    const events = getAttentionEvents(conversationId);

    expect(events.length).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Non-Telegram channels do NOT record Telegram seen signals
// ═══════════════════════════════════════════════════════════════════════════

describe("non-Telegram channel filtering", () => {
  test("email inbound message does not record a Telegram seen signal", async () => {
    const req = makeInboundRequest({
      sourceChannel: "email",
      interface: "email",
      content: "email message",
    });

    const res = await handleChannelInbound(
      req,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(body.accepted).toBe(true);

    // No attention events should be recorded for non-Telegram channels
    const db = getDb();
    const allEvents = db.select().from(conversationAttentionEvents).all();
    expect(allEvents.length).toBe(0);
  });
});

mock.module("../daemon/conversation-store.js", () => ({
  findConversation: (id: string) => _conversationMocks.get(id),
  findConversationBySurfaceId: () => undefined,
  getActiveConversations: () => [],
  createConversation: () => undefined,
}));
mock.module("../daemon/handlers/shared.js", () => ({
  renderHistoryContent: (content: unknown) => ({
    text: typeof content === "string" ? content : JSON.stringify(content),
  }),
}));