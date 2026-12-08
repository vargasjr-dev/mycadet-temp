/**
 * Trust-class gates in `handleApprovalInterception`.
 *
 * The interception dispatcher applies identity-based gates before any decision
 * is resolved:
 *  - An unverified sender (no established identity) auto-denies a pending
 *    approval — a missing-identity actor must not be able to leave a sensitive
 *    request actionable.
 *  - An identity-known non-guardian must NOT auto-deny; it waits for the
 *    guardian and receives a "pending" notice.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

const _conversationMocks = new Map<string, unknown>();
mock.module("../../daemon/conversation-registry.js", () => ({
  findConversation: (id: string) => _conversationMocks.get(id),
}));

// Anchored guardian principal, driven per-test to exercise the guardian
// principal gate (undefined = anchor unresolvable).
let _anchorPrincipalId: string | undefined;
mock.module("../local-actor-identity.js", () => ({
  findLocalGuardianPrincipalId: async () => _anchorPrincipalId,
}));

import type { TrustVerdict } from "@mycadet/gateway-client";
import { z } from "zod";

import {
  handleChannelInbound,
  setAdapterProcessMessage,
} from "../../__tests__/helpers/channel-test-adapter.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import * as providers from "../../messaging/providers/index.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import * as approvalMessageComposer from "../approval-message-composer.js";
import * as gatewayClient from "../gateway-client.js";
import * as pendingInteractions from "../pending-interactions.js";
import { handleApprovalInterception } from "./guardian-approval-interception.js";

await initializeDb();

const ASSISTANT_ID = "self";
const CONVERSATION_ID = "conv-1";
const REQUESTER_CHAT = "requester-chat-1";
const TOOL_NAME = "execute_shell";
const TOOL_INPUT = { command: "rm -rf /tmp/test" };

function registerPendingInteraction(
  requestId: string,
  conversationId: string,
  toolName: string,
  input: Record<string, unknown> = TOOL_INPUT,
): ReturnType<typeof mock> {
  const handleConfirmationResponse = mock(() => {});
  const _mockSession = asConversation({
    handleConfirmationResponse,
    ensureActorScopedHistory: async () => {},
  });
  _conversationMocks.set(conversationId, _mockSession);

  pendingInteractions.register(requestId, {
    conversationId,
    kind: "confirmation",
    confirmationDetails: {
      toolName,
      input,
      riskLevel: "high",
      allowlistOptions: [
        { label: "test", description: "test", pattern: "test" },
      ],
      scopeOptions: [{ label: "everywhere", scope: "everywhere" }],
    },
  });

  return handleConfirmationResponse;
}

describe("approval interception trust-class gates", () => {
  let deliverSpy: ReturnType<typeof spyOn>;
  let composeSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    pendingInteractions.clear();
    _anchorPrincipalId = undefined;
    deliverSpy = spyOn(gatewayClient, "deliverChannelReply").mockResolvedValue({
      ok: true,
    });
    composeSpy = spyOn(
      approvalMessageComposer,
      "composeApprovalMessageGenerative",
    ).mockResolvedValue("test message");
  });

  test("identity-known unknown sender does not auto-deny pending approval", async () => {
    const sessionMock = registerPendingInteraction(
      "req-unknown-no-auto-deny-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      content: "approve",
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: "intruder-user-1",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "unknown",
        requesterExternalUserId: "intruder-user-1",
        guardianExternalUserId: "guardian-1",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("assistant_turn");
    expect(sessionMock).not.toHaveBeenCalled();

    deliverSpy.mockRestore();
    composeSpy.mockRestore();
  });

  test("guardian apr: callback with a principal matching the anchor applies the decision", async () => {
    _anchorPrincipalId = "guardian-principal-1";
    const sessionMock = registerPendingInteraction(
      "req-guardian-apply-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      callbackData: "apr:req-guardian-apply-1:approve_once",
      content: "",
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: "guardian-user-1",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "guardian",
        requesterExternalUserId: "guardian-user-1",
        guardianExternalUserId: "guardian-user-1",
        guardianPrincipalId: "guardian-principal-1",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("decision_applied");
    expect(sessionMock).toHaveBeenCalled();
  });

  test("guardian apr: callback naming no approval action is consumed as a stale button, never routed as text", async () => {
    _anchorPrincipalId = "guardian-principal-1";
    const sessionMock = registerPendingInteraction(
      "req-guardian-retired-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    // The channel normalizers copy callback data into the message content, so
    // a button press arrives with both set to the same string.
    const callbackData = "apr:req-guardian-retired-1:approve_always";
    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      callbackData,
      content: callbackData,
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: "guardian-user-1",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "guardian",
        requesterExternalUserId: "guardian-user-1",
        guardianExternalUserId: "guardian-user-1",
        guardianPrincipalId: "guardian-principal-1",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("stale_ignored");
    // No decision, and no reply: the text parsers never saw the callback.
    expect(sessionMock).not.toHaveBeenCalled();
    expect(deliverSpy).not.toHaveBeenCalled();
    expect(pendingInteractions.getByConversation(CONVERSATION_ID)).toHaveLength(
      1,
    );
  });

  test("guardian apr: callback with a principal NOT matching the anchor is rejected before any decision", async () => {
    _anchorPrincipalId = "the-real-guardian-principal";
    const sessionMock = registerPendingInteraction(
      "req-guardian-mismatch-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      callbackData: "apr:req-guardian-mismatch-1:approve_once",
      content: "",
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: "stale-guardian-user",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "guardian",
        requesterExternalUserId: "stale-guardian-user",
        guardianExternalUserId: "stale-guardian-user",
        guardianPrincipalId: "some-other-principal",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("stale_ignored");
    expect(sessionMock).not.toHaveBeenCalled();
    // Generic failure copy — no oracle about pending requests or permission.
    expect(deliverSpy).toHaveBeenCalledWith(
      "https://gateway.test/deliver",
      expect.objectContaining({
        text: "Sorry, I couldn't process that. Please try again.",
      }),
    );
  });

  test("the principal-gate rejection stays visible only to the actor on Slack", async () => {
    // A rejection that loses its audience is posted to the whole channel,
    // telling everyone present that someone failed a guardian check. The
    // audience is one object rather than a flag beside an id so it cannot be
    // half-dropped, and this pins that it is actually sent.
    _anchorPrincipalId = "the-real-guardian-principal";
    registerPendingInteraction(
      "req-guardian-mismatch-slack",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      callbackData: "apr:req-guardian-mismatch-slack:approve_once",
      content: "",
      conversationExternalId: "C0SLACKROOM",
      sourceChannel: "slack",
      actorExternalId: "U0STALEGUARDIAN",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "slack",
        trustClass: "guardian",
        requesterExternalUserId: "U0STALEGUARDIAN",
        guardianExternalUserId: "U0STALEGUARDIAN",
        guardianPrincipalId: "some-other-principal",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(deliverSpy).toHaveBeenCalledWith(
      "https://gateway.test/deliver",
      expect.objectContaining({
        text: "Sorry, I couldn't process that. Please try again.",
        audience: { kind: "oneReader", userId: "U0STALEGUARDIAN" },
      }),
    );
  });

  test("guardian without a resolved acting principal is rejected before any decision", async () => {
    // Address-only guardian classification (e.g. a binding row with a null
    // principal) must not authorize decisions.
    _anchorPrincipalId = "the-real-guardian-principal";
    const sessionMock = registerPendingInteraction(
      "req-guardian-no-principal-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      callbackData: "apr:req-guardian-no-principal-1:approve_once",
      content: "",
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: "guardian-user-1",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "guardian",
        requesterExternalUserId: "guardian-user-1",
        guardianExternalUserId: "guardian-user-1",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("stale_ignored");
    expect(sessionMock).not.toHaveBeenCalled();
  });

  test("guardian decision defers to the verdict when the anchor read is unresolvable", async () => {
    // Transient gateway miss on the anchor read: the gateway-stamped verdict
    // (which already classified the actor guardian by principal) wins.
    _anchorPrincipalId = undefined;
    const sessionMock = registerPendingInteraction(
      "req-guardian-anchor-miss-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      callbackData: "apr:req-guardian-anchor-miss-1:approve_once",
      content: "",
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: "guardian-user-1",
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "guardian",
        requesterExternalUserId: "guardian-user-1",
        guardianExternalUserId: "guardian-user-1",
        guardianPrincipalId: "guardian-principal-1",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("decision_applied");
    expect(sessionMock).toHaveBeenCalled();
  });

  test("unverified sender (no identity) auto-denies pending approval", async () => {
    const sessionMock = registerPendingInteraction(
      "req-unknown-auto-deny-1",
      CONVERSATION_ID,
      TOOL_NAME,
      TOOL_INPUT,
    );

    const result = await handleApprovalInterception({
      conversationId: CONVERSATION_ID,
      content: "approve",
      conversationExternalId: REQUESTER_CHAT,
      sourceChannel: "telegram",
      actorExternalId: undefined,
      replyCallbackUrl: "https://gateway.test/deliver",
      trustCtx: {
        sourceChannel: "telegram",
        trustClass: "unknown",
      },
      assistantId: ASSISTANT_ID,
    });

    expect(result.handled).toBe(true);
    expect(result.type).toBe("decision_applied");
    expect(sessionMock).toHaveBeenCalled();
    expect(sessionMock.mock.calls[0]?.[0]).toBe("req-unknown-auto-deny-1");
    expect(sessionMock.mock.calls[0]?.[1]).toBe("deny");

    deliverSpy.mockRestore();
    composeSpy.mockRestore();
  });
});

mock.module("../../daemon/conversation-registry.js", () => ({
  findConversation: (id: string) => _conversationMocks.get(id),
}));
mock.module("../local-actor-identity.js", () => ({
  findLocalGuardianPrincipalId: async () => _anchorPrincipalId,
}));
/**
 * Approval-card editing after a button decision, across channels.
 *
 * The card edit is routed by the reply callback URL through the channel edit
 * capability, so the same interception path serves every channel whose
 * transport implements `edit`. These tests drive the Telegram shape end to
 * end at this seam: the gateway forwards the id of the message holding the
 * inline keyboard, and a decision or a stale press must edit exactly that
 * message.
 */

await initializeDb();

const CARD_EDIT_CONVERSATION_ID = "conv-card-edit-1";
const TELEGRAM_REQUESTER_CHAT = "5550100";
const TELEGRAM_CALLBACK_URL = "https://gateway.test/deliver/telegram?chat=1";
const BUTTON_MESSAGE_ID = "4242";

function guardianParams(callbackData: string) {
  return {
    conversationId: CARD_EDIT_CONVERSATION_ID,
    callbackData,
    content: "",
    conversationExternalId: TELEGRAM_REQUESTER_CHAT,
    sourceChannel: "telegram" as const,
    actorExternalId: "guardian-user-1",
    replyCallbackUrl: TELEGRAM_CALLBACK_URL,
    trustCtx: {
      sourceChannel: "telegram" as const,
      trustClass: "guardian" as const,
      requesterExternalUserId: "guardian-user-1",
      guardianExternalUserId: "guardian-user-1",
      guardianPrincipalId: "guardian-principal-1",
    },
    assistantId: ASSISTANT_ID,
    approvalMessageId: BUTTON_MESSAGE_ID,
  };
}

describe("approval card edit after a button decision", () => {
  let editSpy: ReturnType<typeof spyOn>;
  let deliverSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    pendingInteractions.clear();
    _anchorPrincipalId = "guardian-principal-1";
    editSpy = spyOn(providers, "editChannelMessage").mockResolvedValue({
      ok: true,
    });
    deliverSpy = spyOn(gatewayClient, "deliverChannelReply").mockResolvedValue({
      ok: true,
    });
  });

  test("a Telegram approve button edits exactly the card message", async () => {
    registerPendingInteractionFor("req-card-edit-approve");

    const result = await handleApprovalInterception(
      guardianParams("apr:req-card-edit-approve:approve_once"),
    );

    expect(result).toEqual({ handled: true, type: "decision_applied" });
    expect(editSpy).toHaveBeenCalledTimes(1);
    const [callbackUrl, payload] = editSpy.mock.calls[0];
    expect(callbackUrl).toBe(TELEGRAM_CALLBACK_URL);
    expect(payload.chatId).toBe(TELEGRAM_REQUESTER_CHAT);
    expect(payload.messageId).toBe(BUTTON_MESSAGE_ID);
    expect(payload.text).toContain("Approved");

    editSpy.mockRestore();
    deliverSpy.mockRestore();
  });

  test("a Telegram reject button edits the card to Denied", async () => {
    registerPendingInteractionFor("req-card-edit-reject");

    const result = await handleApprovalInterception(
      guardianParams("apr:req-card-edit-reject:reject"),
    );

    expect(result).toEqual({ handled: true, type: "decision_applied" });
    expect(editSpy).toHaveBeenCalledTimes(1);
    const [, payload] = editSpy.mock.calls[0];
    expect(payload.messageId).toBe(BUTTON_MESSAGE_ID);
    expect(payload.text).toContain("Denied");

    editSpy.mockRestore();
    deliverSpy.mockRestore();
  });

  test("a stale Telegram button press marks the card resolved", async () => {
    // Pending interaction exists, but the button belongs to a different,
    // already-settled request: the card must lose its buttons rather than
    // apply to the wrong interaction.
    registerPendingInteractionFor("req-card-edit-live");

    const result = await handleApprovalInterception(
      guardianParams("apr:req-card-edit-settled:approve_once"),
    );

    expect(result).toEqual({ handled: true, type: "stale_ignored" });
    expect(editSpy).toHaveBeenCalledTimes(1);
    const [callbackUrl, payload] = editSpy.mock.calls[0];
    expect(callbackUrl).toBe(TELEGRAM_CALLBACK_URL);
    expect(payload.messageId).toBe(BUTTON_MESSAGE_ID);
    expect(payload.text).toBe("This approval request has been resolved.");
    expect(payload.emphasis).toBe("muted");

    editSpy.mockRestore();
    deliverSpy.mockRestore();
  });
});

mock.module("../../daemon/conversation-registry.js", () => ({
  findConversation: (id: string) => _conversationMocks.get(id),
}));
/**
 * The inbound handoff of the approval-card message id, driven through the
 * real handler.
 *
 * The companion suite (approval-card-edit.test.ts) pins the interception
 * seam but injects `approvalMessageId` directly, so it stays green if the
 * inbound handler stops reading `sourceMetadata.messageId` off the wire.
 * This suite closes that gap: a Telegram button decision enters through
 * `handleChannelInbound` exactly as the gateway forwards it, and the edit
 * must address the message id the wire carried.
 */

process.env.DISABLE_HTTP_AUTH = "true";

await initializeDb();

const CHAT_ID = "chat-123";
const GUARDIAN = "user-1";
const CALLBACK_URL = "https://gateway.test/deliver/telegram";

function resetTables(): void {
  const db = getDb();
  db.run("DELETE FROM channel_inbound_events");
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
  db.run("DELETE FROM external_conversation_bindings");
  db.run("DELETE FROM contact_channels");
  db.run("DELETE FROM contacts");
}

function guardianVerdict(): TrustVerdict {
  return {
    trustClass: "guardian",
    canonicalSenderId: GUARDIAN,
    contactId: "contact-1",
    channelId: "channel-1",
    type: "telegram",
    address: GUARDIAN,
    externalChatId: CHAT_ID,
    status: "active",
    policy: "allow",
    guardianExternalUserId: GUARDIAN,
    guardianDeliveryChatId: CHAT_ID,
    guardianPrincipalId: "cadet-principal-1",
  } satisfies TrustVerdict;
}

function makeInboundRequest(overrides: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/channels/inbound", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Origin": "test-token",
    },
    body: JSON.stringify({
      sourceChannel: "telegram",
      interface: "telegram",
      conversationExternalId: CHAT_ID,
      externalMessageId: `msg-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`,
      content: "hello",
      actorExternalId: GUARDIAN,
      replyCallbackUrl: CALLBACK_URL,
      sourceMetadata: { trustVerdict: guardianVerdict() },
      ...overrides,
    }),
  });
}

function conversationIdFromInboundEvents(): string {
  const rows = getDb()
    .$client.prepare<
      { conversation_id: string },
      []
    >("SELECT conversation_id FROM channel_inbound_events")
    .all();
  expect(rows.length).toBeGreaterThan(0);
  return rows[0].conversation_id;
}

function registerPendingInteractionFor(
  requestId: string,
  conversationId: string = CARD_EDIT_CONVERSATION_ID,
): void {
  const _mockSession = asConversation({
    handleConfirmationResponse: mock(() => {}),
    ensureActorScopedHistory: async () => {},
  });
  _conversationMocks.set(conversationId, _mockSession);

  pendingInteractions.register(requestId, {
    conversationId,
    kind: "confirmation",
    confirmationDetails: {
      toolName: "execute_shell",
      input: { command: "ls" },
      riskLevel: "high",
      allowlistOptions: [
        { label: "test", description: "test", pattern: "test" },
      ],
      scopeOptions: [{ label: "everywhere", scope: "everywhere" }],
    },
  });
}

describe("approval-card edit: inbound message-id handoff", () => {
  beforeEach(() => {
    _anchorPrincipalId = "cadet-principal-1";
  });

  afterEach(() => {
    _anchorPrincipalId = undefined;
  });

  let editSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    resetTables();
    pendingInteractions.clear();
    _conversationMocks.clear();
    setAdapterProcessMessage(undefined);
    editSpy = spyOn(providers, "editChannelMessage").mockResolvedValue({
      ok: true,
    });
  });

  test("a Telegram button press edits the message id the wire carried", async () => {
    // First inbound materializes the conversation the pending approval
    // will hang off, the way a real approval prompt's conversation exists
    // before its buttons are pressed.
    const first = await handleChannelInbound(makeInboundRequest());
    expect(
      z
        .looseObject({ accepted: z.boolean().optional() })
        .parse(await first.json()).accepted,
    ).toBe(true);
    const conversationId = conversationIdFromInboundEvents();
    registerPendingInteractionFor("req-handoff-1", conversationId);

    // The gateway forwards a button press with the keyboard message's id on
    // sourceMetadata.messageId; nothing in this request names the id any
    // other way, so the edit below proves the handler read it off the wire.
    const res = await handleChannelInbound(
      makeInboundRequest({
        content: "",
        callbackData: "apr:req-handoff-1:approve_once",
        sourceMetadata: {
          trustVerdict: guardianVerdict(),
          messageId: BUTTON_MESSAGE_ID,
        },
      }),
    );
    expect(res.status).toBe(200);

    expect(editSpy).toHaveBeenCalledTimes(1);
    const [callbackUrl, payload] = editSpy.mock.calls[0];
    expect(callbackUrl).toBe(CALLBACK_URL);
    expect(payload.chatId).toBe(CHAT_ID);
    expect(payload.messageId).toBe(BUTTON_MESSAGE_ID);
    expect(payload.text).toContain("Approved");

    editSpy.mockRestore();
  });

  test("a button press whose wire carries no message id edits nothing", async () => {
    // The inverse pin: the edit is driven by the wire's id and only by it.
    const first = await handleChannelInbound(makeInboundRequest());
    expect(
      z
        .looseObject({ accepted: z.boolean().optional() })
        .parse(await first.json()).accepted,
    ).toBe(true);
    const conversationId = conversationIdFromInboundEvents();
    registerPendingInteractionFor("req-handoff-2", conversationId);

    const res = await handleChannelInbound(
      makeInboundRequest({
        content: "",
        callbackData: "apr:req-handoff-2:approve_once",
        sourceMetadata: { trustVerdict: guardianVerdict() },
      }),
    );
    expect(res.status).toBe(200);

    expect(editSpy).not.toHaveBeenCalled();

    editSpy.mockRestore();
  });
});
