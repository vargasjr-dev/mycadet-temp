import { beforeEach, describe, expect, mock, test } from "bun:test";

import {
  bridgeState,
  gatewayGuardianRequestsStoreBridge,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { conversations } from "../persistence/schema/conversations.js";
import type {
  ConversationCandidate,
  ConversationCandidateSet,
} from "./conversation-candidates.js";
import {
  buildConversationCandidates,
  serializeCandidatesForPrompt,
} from "./conversation-candidates.js";
import { createDecision } from "./decisions-store.js";
import { createDelivery } from "./deliveries-store.js";
import { createEvent } from "./events-store.js";
import { recordGuardianRequestDeliveries } from "./guardian-delivery-recorder.js";
import type { NotificationChannel } from "./types.js";

/**
 * DB-backed tests for guardian-context enrichment of notification conversation
 * candidates.
 *
 * `buildConversationCandidates` counts each candidate's pending guardian
 * requests through the gateway client's conversation-scope query, which
 * matches both a request's source conversation and any conversation its card
 * was delivered to. These tests lock that wiring — in particular that a
 * request delivered to a conversation different from its synthetic source is
 * still counted for the conversation that shows the card.
 */

// The recorder and candidate builder go through the gateway client; serve
// that surface from the in-memory sim the tests seed.

mock.module(
  "../channels/gateway-guardian-requests.js",
  () => gatewayGuardianRequestsStoreBridge,
);

await initializeDb();

const TEST_PRINCIPAL = "test-principal-id";
const CHANNEL = "cadet";

function resetTables(): void {
  const db = getDb();
  bridgeState.reset();
  db.run("DELETE FROM notification_deliveries");
  db.run("DELETE FROM notification_decisions");
  db.run("DELETE FROM notification_events");
  db.run("DELETE FROM conversations");
}

/**
 * Seed a conversation the candidate builder will surface: a "sent" notification
 * delivery wired event -> decision -> delivery -> conversation on `channel`.
 */
function seedCandidateConversation(
  conversationId: string,
  channel: NotificationChannel = CHANNEL,
): void {
  const db = getDb();
  const now = Date.now();
  db.insert(conversations)
    .values({
      id: conversationId,
      title: "Test thread",
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const eventId = `evt-${conversationId}`;
  const decisionId = `dec-${conversationId}`;
  createEvent({
    id: eventId,
    sourceEventName: "schedule.notify",
    sourceChannel: channel,
    sourceContextId: conversationId,
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    payload: {},
  });
  createDecision({
    id: decisionId,
    notificationEventId: eventId,
    shouldNotify: true,
    selectedChannels: [channel],
    reasoningSummary: "test",
    confidence: 1,
    fallbackUsed: false,
  });
  createDelivery({
    id: `del-${conversationId}`,
    notificationDecisionId: decisionId,
    channel,
    destination: "dest",
    status: "sent",
    attempt: 1,
    sentAt: now,
    conversationId,
  });
}

async function candidateFor(
  conversationId: string,
  channel: NotificationChannel = CHANNEL,
) {
  const set = await buildConversationCandidates([channel]);
  return set[channel]?.find((c) => c.conversationId === conversationId);
}

describe("buildConversationCandidates guardian enrichment", () => {
  beforeEach(() => {
    resetTables();
  });

  test("counts pending requests via both source and delivery conversation scope", async () => {
    const convId = "conv-guardian";
    seedCandidateConversation(convId);

    // (1) pending request whose SOURCE conversation is the candidate.
    bridgeState.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: convId,
      guardianPrincipalId: TEST_PRINCIPAL,
    });

    // (2) pending request with a synthetic source id whose card was DELIVERED
    // to the candidate conversation (a different conversation than its source).
    const delivered = bridgeState.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceConversationId: "access-req-xyz",
      guardianPrincipalId: TEST_PRINCIPAL,
    });
    bridgeState.seedDelivery({
      requestId: delivered.id,
      destinationChannel: CHANNEL,
      destinationConversationId: convId,
    });

    expect(
      (await candidateFor(convId))?.guardianContext
        ?.pendingUnresolvedRequestCount,
    ).toBe(2);
  });

  test("omits guardian context when the conversation's only request is resolved", async () => {
    const convId = "conv-resolved";
    seedCandidateConversation(convId);

    const req = bridgeState.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: convId,
      guardianPrincipalId: TEST_PRINCIPAL,
    });
    await bridgeState.module.updateGuardianRequest(req.id, {
      status: "approved",
    });

    // The conversation still surfaces as a candidate (it had a delivery), but
    // with no guardian context since nothing is pending.
    const candidate = await candidateFor(convId);
    expect(candidate).toBeDefined();
    expect(candidate?.guardianContext).toBeUndefined();
  });

  test("counts a Slack channel card recorded through the real recorder", async () => {
    const SLACK = "slack";
    const convId = "conv-slack-card";
    seedCandidateConversation(convId, SLACK);

    // Channel-only access request: a synthetic source conversation, card
    // delivered to a Slack chat. The recorder records the card's internal
    // conversation, so the Slack candidate counts it.
    const req = bridgeState.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "slack",
      sourceConversationId: "access-req-synthetic",
      guardianPrincipalId: TEST_PRINCIPAL,
    });
    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "slack",
          destination: "slack-chat-1",
          status: "sent",
          conversationId: convId,
          messageId: "ts-1",
        },
      ],
    });

    expect(
      (await candidateFor(convId, SLACK))?.guardianContext
        ?.pendingUnresolvedRequestCount,
    ).toBe(1);
  });
});

/**
 * Focused tests for conversation candidate building and prompt serialization.
 *
 * Validates that the candidate builder produces correct, lightweight metadata
 * and that the prompt serializer formats it in a token-efficient way.
 */

// -- serializeCandidatesForPrompt tests ---------------------------------------

describe("serializeCandidatesForPrompt", () => {
  test("returns null for empty candidate set", () => {
    expect(serializeCandidatesForPrompt({})).toBeNull();
  });

  test("returns null when all channels have empty arrays", () => {
    const set: ConversationCandidateSet = { cadet: [] };
    expect(serializeCandidatesForPrompt(set)).toBeNull();
  });

  test("serializes a single channel with one candidate", () => {
    const set: ConversationCandidateSet = {
      cadet: [
        {
          conversationId: "conv-001",
          title: "Reminder thread",
          updatedAt: 1700000000000,
          latestSourceEventName: "schedule.notify",
          channel: "cadet",
        },
      ],
    };

    const result = serializeCandidatesForPrompt(set);
    expect(result).not.toBeNull();
    expect(result).toContain("Channel: cadet");
    expect(result).toContain("id=conv-001");
    expect(result).toContain('title="Reminder thread"');
    expect(result).toContain('lastEvent="schedule.notify"');
  });

  test("serializes untitled conversations with placeholder", () => {
    const set: ConversationCandidateSet = {
      cadet: [
        {
          conversationId: "conv-002",
          title: null,
          updatedAt: 1700000000000,
          latestSourceEventName: null,
          channel: "cadet",
        },
      ],
    };

    const result = serializeCandidatesForPrompt(set)!;
    expect(result).toContain('title="(untitled)"');
    expect(result).not.toContain("lastEvent=");
  });

  test("includes guardian context when present", () => {
    const set: ConversationCandidateSet = {
      cadet: [
        {
          conversationId: "conv-003",
          title: "Guardian thread",
          updatedAt: 1700000000000,
          latestSourceEventName: "guardian.question",
          channel: "cadet",
          guardianContext: { pendingUnresolvedRequestCount: 3 },
        },
      ],
    };

    const result = serializeCandidatesForPrompt(set)!;
    expect(result).toContain("pendingRequests=3");
  });

  test("serializes multiple channels", () => {
    const set: ConversationCandidateSet = {
      cadet: [
        {
          conversationId: "conv-001",
          title: "Cadet thread",
          updatedAt: 1700000000000,
          latestSourceEventName: "schedule.notify",
          channel: "cadet",
        },
      ],
      telegram: [
        {
          conversationId: "conv-002",
          title: "Telegram thread",
          updatedAt: 1700000000000,
          latestSourceEventName: "guardian.question",
          channel: "telegram",
        },
      ],
    };

    const result = serializeCandidatesForPrompt(set)!;
    expect(result).toContain("Channel: cadet");
    expect(result).toContain("Channel: telegram");
    expect(result).toContain("id=conv-001");
    expect(result).toContain("id=conv-002");
  });

  test("serializes multiple candidates per channel", () => {
    const set: ConversationCandidateSet = {
      cadet: [
        {
          conversationId: "conv-001",
          title: "First thread",
          updatedAt: 1700000000000,
          latestSourceEventName: "schedule.notify",
          channel: "cadet",
        },
        {
          conversationId: "conv-002",
          title: "Second thread",
          updatedAt: 1699999000000,
          latestSourceEventName: "guardian.question",
          channel: "cadet",
          guardianContext: { pendingUnresolvedRequestCount: 1 },
        },
      ],
    };

    const result = serializeCandidatesForPrompt(set)!;
    expect(result).toContain("id=conv-001");
    expect(result).toContain("id=conv-002");
    expect(result).toContain("pendingRequests=1");
  });
});

// -- ConversationCandidate type correctness -----------------------------------------

describe("ConversationCandidate type", () => {
  test("candidate has all required fields", () => {
    const candidate: ConversationCandidate = {
      conversationId: "conv-test",
      title: "Test",
      updatedAt: Date.now(),
      latestSourceEventName: "test.event",
      channel: "cadet",
    };
    expect(candidate.conversationId).toBe("conv-test");
    expect(candidate.guardianContext).toBeUndefined();
  });

  test("candidate can include guardian context", () => {
    const candidate: ConversationCandidate = {
      conversationId: "conv-test",
      title: "Test",
      updatedAt: Date.now(),
      latestSourceEventName: "guardian.question",
      channel: "cadet",
      guardianContext: { pendingUnresolvedRequestCount: 5 },
    };
    expect(candidate.guardianContext?.pendingUnresolvedRequestCount).toBe(5);
  });
});
