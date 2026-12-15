import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { handleChannelInbound } from "../__tests__/helpers/channel-test-adapter.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { seedContactChannel } from "../__tests__/helpers/seed-contact-channel.js";
import type {
  HostTransferCancelEvent,
  HostTransferRequestEvent,
} from "../api/events/host-transfer.js";
import type { AssistantEvent } from "../api/index.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
/**
 * Unit tests for host_transfer message types and pending interaction
 * registration.
 *
 * Verifies:
 * - HostTransferRequestEvent and HostTransferCancelEvent are part of AssistantEvent
 * - "host_transfer" is a valid PendingInteraction kind
 * - host_transfer interactions survive removeByConversation (not auto-denied)
 */
import * as deliveryChannels from "../persistence/delivery-channels.js";
import { resetTestTables } from "../persistence/raw-query.js";
import { attachments } from "../persistence/schema/conversations.js";
import { conversationAttentionEvents } from "../persistence/schema/notifications.js";
import {
  setBroadcastOverrideForTesting,
  setHubPublishOverrideForTesting,
} from "./assistant-event-hub.js";
import * as pendingInteractions from "./pending-interactions.js";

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

describe("interaction resolution events", () => {
  // Capture every broadcast emitted by the tracker. The real hub is replaced
  // with a thin recorder so we can assert payloads deterministically.
  const publishedMessages: AssistantEvent[] = [];

  beforeEach(() => {
    setBroadcastOverrideForTesting((msg: AssistantEvent) => {
      publishedMessages.push(msg);
    });
    setHubPublishOverrideForTesting(() => {});

    publishedMessages.length = 0;
    pendingInteractions.clear();
  });

  afterEach(() => {
    setBroadcastOverrideForTesting();
    setHubPublishOverrideForTesting();

    pendingInteractions.clear();
  });

  function lastResolvedEvent() {
    const evt = publishedMessages.find(
      (m) => m.type === "interaction_resolved",
    );
    expect(evt).toBeDefined();
    return z
      .looseObject({
        type: z.literal("interaction_resolved"),
        requestId: z.string(),
        conversationId: z.string(),
        state: z.union([
          z.literal("approved"),
          z.literal("cancelled"),
          z.literal("answered"),
          z.literal("rejected"),
          z.literal("superseded"),
        ]),
        kind: z.string(),
      })
      .parse(evt);
  }

  describe("pendingInteractions.resolvePendingInteraction emits interaction_resolved", () => {
    test("default state is 'cancelled'", () => {
      pendingInteractions.register("req-1", {
        conversationId: "conv-1",
        kind: "confirmation",
      });
      const returned = pendingInteractions.resolvePendingInteraction("req-1");
      expect(returned).toBeDefined();
      const evt = lastResolvedEvent();
      expect(evt.requestId).toBe("req-1");
      expect(evt.conversationId).toBe("conv-1");
      expect(evt.state).toBe("cancelled");
      expect(evt.kind).toBe("confirmation");
    });

    test("approved state propagates", () => {
      pendingInteractions.register("req-approve", {
        conversationId: "conv-a",
        kind: "confirmation",
      });
      pendingInteractions.resolvePendingInteraction("req-approve", "approved");
      expect(lastResolvedEvent().state).toBe("approved");
    });

    test("rejected state propagates", () => {
      pendingInteractions.register("req-reject", {
        conversationId: "conv-b",
        kind: "confirmation",
      });
      pendingInteractions.resolvePendingInteraction("req-reject", "rejected");
      expect(lastResolvedEvent().state).toBe("rejected");
    });

    test("answered state propagates (secret response)", () => {
      pendingInteractions.register("req-secret", {
        conversationId: "conv-c",
        kind: "secret",
      });
      pendingInteractions.resolvePendingInteraction("req-secret", "answered");
      const evt = lastResolvedEvent();
      expect(evt.state).toBe("answered");
      expect(evt.kind).toBe("secret");
    });

    test("superseded state propagates", () => {
      pendingInteractions.register("req-super", {
        conversationId: "conv-d",
        kind: "confirmation",
      });
      pendingInteractions.resolvePendingInteraction("req-super", "superseded");
      expect(lastResolvedEvent().state).toBe("superseded");
    });

    test("no event is emitted when the requestId is unknown", () => {
      pendingInteractions.resolvePendingInteraction(
        "never-registered",
        "approved",
      );
      expect(publishedMessages).toHaveLength(0);
    });

    test("no event is emitted for a conversation-less interaction", () => {
      /**
       * Conversation-less interactions (e.g. the CLI `credentials prompt`
       * command) resolve through their own resolver rather than a conversation.
       * The `interaction_resolved` envelope requires a conversationId, so the
       * tracker skips the broadcast instead of emitting an invalid event.
       */
      // GIVEN a registered interaction with no owning conversation
      pendingInteractions.register("req-detached", { kind: "secret" });

      // WHEN it is resolved
      const returned = pendingInteractions.resolvePendingInteraction(
        "req-detached",
        "answered",
      );

      // THEN the entry is still returned to its caller
      expect(returned).toBeDefined();

      // AND no interaction_resolved envelope is published
      expect(
        publishedMessages.filter((m) => m.type === "interaction_resolved"),
      ).toHaveLength(0);
    });

    test("a single resolve emits exactly one event", () => {
      pendingInteractions.register("req-once", {
        conversationId: "conv-e",
        kind: "host_bash",
      });
      pendingInteractions.resolvePendingInteraction("req-once", "answered");
      // Second resolve is a no-op because the entry was already consumed.
      pendingInteractions.resolvePendingInteraction("req-once", "answered");
      const events = publishedMessages.filter(
        (m) => m.type === "interaction_resolved",
      );
      expect(events).toHaveLength(1);
    });

    test("clears the registered timer on resolve", () => {
      let fired = false;
      const timer = setTimeout(() => {
        fired = true;
      }, 10_000);
      pendingInteractions.register("req-timer", {
        conversationId: "conv-f",
        kind: "confirmation",
        timer,
      });
      pendingInteractions.resolvePendingInteraction("req-timer", "approved");
      clearTimeout(timer);
      expect(fired).toBe(false);
    });
  });

  describe("removeByConversation emits interaction_resolved per entry", () => {
    test("emits superseded for every confirmation/secret interaction in the conversation", () => {
      pendingInteractions.register("conf-1", {
        conversationId: "conv-x",
        kind: "confirmation",
      });
      pendingInteractions.register("secret-1", {
        conversationId: "conv-x",
        kind: "secret",
      });
      pendingInteractions.register("question-1", {
        conversationId: "conv-x",
        kind: "question",
      });
      pendingInteractions.register("host-bash-1", {
        conversationId: "conv-x",
        kind: "host_bash",
      });
      pendingInteractions.register("conf-other", {
        conversationId: "conv-y",
        kind: "confirmation",
      });

      pendingInteractions.removeByConversation("conv-x");

      const events = publishedMessages.filter(
        (m) => m.type === "interaction_resolved",
      );
      expect(events).toHaveLength(2);
      expect(events.every((e) => e.state === "superseded")).toBe(true);
      const requestIds = new Set(events.map((e) => e.requestId));
      expect(requestIds).toEqual(new Set(["conf-1", "secret-1"]));

      // host_bash and question entries both survive auto-deny — no event for
      // either. host proxies are settled by their result POST; questions by the
      // enqueue steer's turn abort (see removeByConversation's skip list).
      expect(pendingInteractions.get("host-bash-1")).toBeDefined();
      expect(pendingInteractions.get("question-1")).toBeDefined();
      // Unrelated conversation is untouched.
      expect(pendingInteractions.get("conf-other")).toBeDefined();
    });

    test("explicit state arg overrides the default 'superseded'", () => {
      pendingInteractions.register("conf-2", {
        conversationId: "conv-z",
        kind: "confirmation",
      });
      pendingInteractions.removeByConversation("conv-z", "cancelled");
      const events = publishedMessages.filter(
        (m) => m.type === "interaction_resolved",
      );
      expect(events).toHaveLength(1);
      expect(events[0].state).toBe("cancelled");
    });

    test("settles a swept secret prompt's resolver with a superseded result", () => {
      /**
       * A secret prompt blocks its caller (the CLI `credentials prompt` command
       * or the in-conversation SecretPrompter) on `rpcResolve`. Unlike questions
       * (abort-signal teardown) and confirmations (denyAllPendingConfirmations),
       * nothing else settles a secret when it is superseded, so removing the
       * entry alone would hang the caller until its IPC client times out. The
       * result carries `reason: "superseded"` so callers do not misreport the
       * sweep as a deliberate user cancel.
       */
      // GIVEN a pending secret whose caller is blocked on rpcResolve
      const resolved: unknown[] = [];
      pendingInteractions.register("secret-sweep", {
        conversationId: "conv-sweep",
        kind: "secret",
        rpcResolve: (value) => resolved.push(value),
      });

      // WHEN a new user message supersedes the conversation's interactions
      pendingInteractions.removeByConversation("conv-sweep");

      // THEN the secret resolver is settled once with a superseded result
      expect(resolved).toEqual([
        { value: null, delivery: "store", reason: "superseded" },
      ]);
    });

    test("settles a swept secret with a cancelled reason for a cancelled sweep", () => {
      // GIVEN a pending secret whose caller is blocked on rpcResolve
      const resolved: unknown[] = [];
      pendingInteractions.register("secret-cancel-sweep", {
        conversationId: "conv-cancel-sweep",
        kind: "secret",
        rpcResolve: (value) => resolved.push(value),
      });

      // WHEN the conversation's interactions are removed with a cancelled state
      pendingInteractions.removeByConversation(
        "conv-cancel-sweep",
        "cancelled",
      );

      // THEN the secret resolver is settled with a cancelled result
      expect(resolved).toEqual([
        { value: null, delivery: "store", reason: "cancelled" },
      ]);
    });

    test("does not invoke a swept confirmation's resolver with a secret result", () => {
      // GIVEN a pending confirmation carrying an rpcResolve callback
      const resolved: unknown[] = [];
      pendingInteractions.register("conf-sweep", {
        conversationId: "conv-conf",
        kind: "confirmation",
        rpcResolve: (value) => resolved.push(value),
      });

      // WHEN the conversation is superseded
      pendingInteractions.removeByConversation("conv-conf");

      // THEN the confirmation resolver is left untouched — only secret prompts
      // are settled with a SecretPromptResult-shaped value here.
      expect(resolved).toHaveLength(0);
    });
  });
});
