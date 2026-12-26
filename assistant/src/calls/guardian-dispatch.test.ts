import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createGuardianBinding } from "../__tests__/helpers/create-guardian-binding.js";
import { deriveGuardianDeliveries } from "../__tests__/helpers/derive-guardian-delivery.js";
import { resetGatewayAclStore } from "../__tests__/helpers/gateway-acl-store.js";
import {
  bridgeState,
  useGuardianRequestStore,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";
import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { conversations } from "../persistence/schema/conversations.js";
import { createCallSession, createPendingQuestion } from "./call-store.js";
import { dispatchGuardianQuestion } from "./guardian-dispatch.js";

// Derive the gateway response from the bindings seeded by resetTables().
useGuardianDeliveryRequests(() => deriveGuardianDeliveries());

import {
  blockSignalInserts,
  clearSignals,
  recordedSignals,
  signalDeliveries,
} from "../__tests__/helpers/notifications.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { mockHttp } from "../__tests__/requests-mock.js";
useMemorySecureKeys({ "credential/telegram/bot_token": "test-token" });
let unblock: (() => void) | undefined;
afterEach(() => {
  unblock?.();
  unblock = undefined;
});
function serveTelegram(chat: string) {
  createGuardianBinding({
    channel: "telegram",
    guardianExternalUserId: "tg-user",
    guardianDeliveryChatId: chat,
    guardianPrincipalId: "test-principal-id",
    verifiedVia: "test",
  });
  mockHttp().on("api.telegram.org", () =>
    Response.json({ ok: true, result: { message_id: 123 } }),
  );
}
function paired() {
  const id = signalDeliveries().find(
    (d) => d.channel === "cadet",
  )?.conversationId;
  if (!id) {
    throw new Error("Expected a paired Cadet conversation");
  }
  return id;
}
// Guardian requests/deliveries are created through the gateway client; serve
// that surface from the in-memory sim the assertions read.

useGuardianRequestStore();

await initializeDb();

function ensureConversation(id: string): void {
  const db = getDb();
  const now = Date.now();
  db.insert(conversations)
    .values({
      id,
      title: `Conversation ${id}`,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function requestsForCallSession(callSessionId: string) {
  return [...bridgeState.requests.values()]
    .filter((r) => r.callSessionId === callSessionId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function deliveryFor(requestId: string, channel: string) {
  return bridgeState.deliveries.find(
    (d) => d.requestId === requestId && d.destinationChannel === channel,
  );
}

function resetTables(): void {
  const db = getDb();
  bridgeState.reset();
  db.run("DELETE FROM call_pending_questions");
  db.run("DELETE FROM call_events");
  db.run("DELETE FROM call_sessions");
  db.run("DELETE FROM conversations");
  db.run("DELETE FROM contact_channels");
  db.run("DELETE FROM contacts");
  resetGatewayAclStore();

  // Seed the cadet guardian binding (gateway does this at startup in production)
  createGuardianBinding({
    channel: "cadet",
    guardianExternalUserId: "test-principal-id",
    guardianDeliveryChatId: "local",
    guardianPrincipalId: "test-principal-id",
    verifiedVia: "bootstrap",
  });
  clearSignals();
}

describe("guardian-dispatch", () => {
  beforeEach(() => {
    resetTables();
  });

  test("creates a guardian action request and cadet delivery from pipeline results", async () => {
    const convId = "conv-dispatch-1";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "What is the gate code?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const [request] = requestsForCallSession(session.id);
    expect(request).toBeDefined();
    expect(request!.status).toBe("pending");
    expect(request!.questionText).toBe("What is the gate code?");
    // principalId comes from the local guardian binding (same source the actor submits)
    expect(request!.guardianPrincipalId).toBe("test-principal-id");

    const cadetDelivery = deliveryFor(request!.id, "cadet");
    expect(cadetDelivery).toBeDefined();
    expect(cadetDelivery!.status).toBe("sent");
    expect(cadetDelivery!.destinationConversationId).toBe(paired());
  });

  test("stamps the request principal from the local source the actor submits, not the (possibly drifted) gateway binding", async () => {
    // Simulate gateway/local binding drift: the local guardian binding (the
    // source the actor submit path reads) carries a different principal than
    // the gateway would. The request must be stamped with that local value so
    // a later actor submission matches (no identity_mismatch under drift).
    const db = getDb();
    db.run("DELETE FROM contact_channels");
    db.run("DELETE FROM contacts");
    resetGatewayAclStore();
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "local-actor-principal",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "local-actor-principal",
      verifiedVia: "bootstrap",
    });

    const convId = "conv-dispatch-drift";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Drifted bindings?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const [request] = requestsForCallSession(session.id);
    expect(request).toBeDefined();
    expect(request!.guardianPrincipalId).toBe("local-actor-principal");
  });

  test("skips dispatch when no local guardian binding exists (no principal to stamp)", async () => {
    const db = getDb();
    db.run("DELETE FROM contact_channels");
    db.run("DELETE FROM contacts");
    resetGatewayAclStore();

    const convId = "conv-dispatch-no-principal";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "No principal available");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    // No request is created and the pipeline is never invoked.
    expect(requestsForCallSession(session.id)).toHaveLength(0);
    expect(recordedSignals()).toHaveLength(0);
  });

  test("creates a telegram guardian delivery with binding metadata when pipeline sends telegram", async () => {
    const convId = "conv-dispatch-2";
    ensureConversation(convId);

    serveTelegram("tg-chat-999");

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Should I proceed?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const [request] = requestsForCallSession(session.id);
    const telegramDelivery = deliveryFor(request!.id, "telegram");
    expect(telegramDelivery).toBeDefined();
    expect(telegramDelivery!.status).toBe("sent");
    expect(telegramDelivery!.destinationChatId).toBe("tg-chat-999");
  });

  test("marks non-sent pipeline delivery results as failed", async () => {
    unblock = blockSignalInserts();
    const convId = "conv-dispatch-3";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Error case");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const [request] = requestsForCallSession(session.id);
    const cadetDelivery = deliveryFor(request!.id, "cadet");
    expect(cadetDelivery).toBeDefined();
    expect(cadetDelivery!.status).toBe("failed");
  });

  test("persists toolName and inputDigest on the guardian request for tool-approval dispatches", async () => {
    const convId = "conv-dispatch-5";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(
      session.id,
      "Allow send_email to bob@example.com?",
    );

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
      toolName: "send_email",
      inputDigest: "abc123def456",
    });

    const [request] = requestsForCallSession(session.id);
    expect(request).toBeDefined();
    expect(request!.toolName).toBe("send_email");
    expect(request!.inputDigest).toBe("abc123def456");

    const signalParams = recordedSignals()[0];
    const payload = signalParams.contextPayload!;
    expect(payload.requestKind).toBe("pending_question");
    expect(payload.toolName).toBe("send_email");
  });

  test("omitting toolName and inputDigest stores null for informational ASK_GUARDIAN dispatches", async () => {
    const convId = "conv-dispatch-6";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "What time works?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const [request] = requestsForCallSession(session.id);
    expect(request).toBeDefined();
    expect(request!.toolName).toBeNull();
    expect(request!.inputDigest).toBeNull();
  });

  test("includes activeGuardianRequestCount in context payload", async () => {
    const convId = "conv-dispatch-7";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "First question");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const signalParams = recordedSignals()[0];
    const payload = signalParams.contextPayload!;
    // The request was just created so there is 1 pending request for this session
    expect(payload.activeGuardianRequestCount).toBe(1);
    expect(payload.callSessionId).toBe(session.id);
    expect(payload.requestKind).toBe("pending_question");
    expect(payload.toolName).toBeUndefined();
    expect(payload.pendingQuestionId).toBeUndefined();
  });

  test("repeated guardian questions in the same call each create per-request delivery rows even when sharing a conversation", async () => {
    const convId = "conv-dispatch-reuse-1";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });

    // First dispatch
    const pq1 = createPendingQuestion(session.id, "What is the gate code?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq1,
    });

    // Second dispatch (same call session, same shared conversation)
    const sharedConversationId = paired();
    clearSignals();
    const pq2 = createPendingQuestion(session.id, "Should I let them in?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq2,
    });

    // Both dispatches should have created separate requests
    const requests = requestsForCallSession(session.id);
    expect(requests).toHaveLength(2);
    expect(requests[0].questionText).toBe("What is the gate code?");
    expect(requests[1].questionText).toBe("Should I let them in?");

    // Each request should have its own delivery row, both pointing to the shared conversation
    for (const req of requests) {
      const delivery = deliveryFor(req.id, "cadet");
      expect(delivery).toBeDefined();
      expect(delivery!.status).toBe("sent");
      expect(delivery!.destinationConversationId).toBe(sharedConversationId);
    }

    // Total delivery rows should be 2 (one per request), not 1
    const allDeliveries = bridgeState.deliveries.filter(
      (d) => d.destinationConversationId === sharedConversationId,
    );
    expect(allDeliveries).toHaveLength(2);

    // Second dispatch should report a higher activeGuardianRequestCount
    const secondPayload = recordedSignals()[0].contextPayload!;
    expect(secondPayload.activeGuardianRequestCount).toBe(2);
  });

  test("second guardian question in same call session passes conversationAffinityHint with first conversation ID", async () => {
    const convId = "conv-dispatch-affinity-1";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });

    // First dispatch — no affinity hint expected (no prior delivery exists)
    const pq1 = createPendingQuestion(session.id, "First question");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq1,
    });

    // Second dispatch — should carry the affinity hint from the first delivery
    const sharedConversationId = paired();
    clearSignals();
    const pq2 = createPendingQuestion(session.id, "Second question");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq2,
    });

    expect(paired()).toBe(sharedConversationId);
  });

  test("ASK_GUARDIAN_APPROVAL path (toolName present) uses same-thread affinity on second dispatch", async () => {
    const convId = "conv-dispatch-affinity-tool";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });

    // First dispatch — tool-approval style pending_question (toolName set)
    const pq1 = createPendingQuestion(
      session.id,
      "Allow send_email to bob@example.com?",
    );

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq1,
      toolName: "send_email",
    });

    // Second dispatch — also with toolName
    const sharedConversationId = paired();
    clearSignals();
    const pq2 = createPendingQuestion(
      session.id,
      "Allow run_script with sudo?",
    );

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq2,
      toolName: "run_script",
    });

    expect(paired()).toBe(sharedConversationId);
  });

  test("third guardian question in same call session also carries affinity hint", async () => {
    const convId = "conv-dispatch-affinity-2";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });

    // Dispatch three guardian questions in the same call session
    for (let i = 0; i < 3; i++) {
      clearSignals();
      const pq = createPendingQuestion(session.id, `Question ${i + 1}`);

      await dispatchGuardianQuestion({
        callSessionId: session.id,
        conversationId: convId,
        assistantId: "self",
        pendingQuestion: pq,
      });

      const first = requestsForCallSession(session.id)[0]!;
      expect(paired()).toEqual(
        deliveryFor(first.id, "cadet")!.destinationConversationId!,
      );
    }
  });
});

describe("ASK_GUARDIAN notification path", () => {
  beforeEach(() => {
    resetTables();
  });

  test("dispatches through emitNotificationSignal with guardian context metadata", async () => {
    const convId = "conv-guardian-notif-1";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "What is the gate code?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    expect(recordedSignals().length).toBe(1);
    const signalParams = recordedSignals()[0];
    expect(signalParams.sourceEventName).toBe("guardian.question");
    expect(signalParams.sourceChannel).toBe("phone");
    expect(signalParams.dedupeKey).toMatch(/^guardian:/);

    const hints = signalParams.attentionHints!;
    expect(hints.requiresAction).toBe(true);
    expect(hints.urgency).toBe("high");
    expect(hints.isAsyncBackground).toBe(false);
    expect(hints.visibleInSourceNow).toBe(false);

    const payload = signalParams.contextPayload!;
    expect(payload.questionText).toBe("What is the gate code?");
    expect(payload.callSessionId).toBe(session.id);
    expect(payload.requestKind).toBe("pending_question");
    expect(payload.toolName).toBeUndefined();
    expect(payload.pendingQuestionId).toBeUndefined();
    expect(payload.requestId).toBeDefined();
    expect(payload.requestCode).toBeDefined();
  });

  test("creates guardian action deliveries from notification pipeline delivery results", async () => {
    const convId = "conv-guardian-notif-3";
    ensureConversation(convId);

    serveTelegram("tg-chat-abc");

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Ship it?");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    const request = requestsForCallSession(session.id)[0];
    const deliveries = bridgeState.deliveries.filter(
      (d) => d.requestId === request!.id,
    );

    expect(deliveries).toHaveLength(2);
    const telegram = deliveries.find(
      (d) => d.destinationChannel === "telegram",
    );
    const cadet = deliveries.find((d) => d.destinationChannel === "cadet");
    expect(telegram).toBeDefined();
    expect(telegram!.destinationChatId).toBe("tg-chat-abc");
    expect(telegram!.status).toBe("sent");
    expect(cadet).toBeDefined();
    expect(cadet!.destinationConversationId).toBe(paired());
    expect(cadet!.status).toBe("sent");
  });

  test("creates a failed cadet delivery when pipeline emits no cadet result", async () => {
    unblock = blockSignalInserts();
    const convId = "conv-guardian-notif-4";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Fallback row test");

    await expect(
      dispatchGuardianQuestion({
        callSessionId: session.id,
        conversationId: convId,
        assistantId: "self",
        pendingQuestion: pq,
      }),
    ).resolves.toBeUndefined();

    const request = requestsForCallSession(session.id)[0];
    const cadetDelivery = bridgeState.deliveries.find(
      (d) => d.requestId === request!.id && d.destinationChannel === "cadet",
    );

    expect(cadetDelivery).toBeDefined();
    expect(cadetDelivery!.status).toBe("failed");
  });

  test("context payload includes callSessionId and activeGuardianRequestCount for candidate-affinity", async () => {
    const convId = "conv-guardian-notif-affinity";
    ensureConversation(convId);

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Affinity test question");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    expect(recordedSignals().length).toBe(1);
    const signalParams = recordedSignals()[0];
    const payload = signalParams.contextPayload!;

    // callSessionId is present for the decision engine to match candidates to the current call
    expect(payload.callSessionId).toBe(session.id);
    // activeGuardianRequestCount provides a hint about whether to reuse an existing thread
    expect(typeof payload.activeGuardianRequestCount).toBe("number");
    expect(payload.activeGuardianRequestCount).toBeGreaterThanOrEqual(1);
  });

  test("follow-up/timeout flow is unchanged — expired request still gets fallback delivery on no pipeline result", async () => {
    unblock = blockSignalInserts();
    const convId = "conv-guardian-notif-timeout";
    ensureConversation(convId);

    // Simulate a scenario where the pipeline returns no delivery results (e.g. blocked)

    const session = createCallSession({
      conversationId: convId,
      provider: "twilio",
      fromNumber: "+15550001111",
      toNumber: "+15550002222",
    });
    const pq = createPendingQuestion(session.id, "Timeout scenario");

    await dispatchGuardianQuestion({
      callSessionId: session.id,
      conversationId: convId,
      assistantId: "self",
      pendingQuestion: pq,
    });

    // The dispatch should still create a failed fallback delivery row
    const request = requestsForCallSession(session.id)[0];
    expect(request).toBeDefined();

    const delivery = bridgeState.deliveries.find(
      (d) => d.requestId === request!.id && d.destinationChannel === "cadet",
    );
    expect(delivery).toBeDefined();
    expect(delivery!.status).toBe("failed");
  });
});
