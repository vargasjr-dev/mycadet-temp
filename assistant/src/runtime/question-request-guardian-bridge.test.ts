/**
 * Tests for the question → guardian.question bridge
 * (`question-request-guardian-bridge.ts`): the emitted signal must be
 * deliverable (NOT source-active suppressed) and carry the option payload the
 * broadcaster renders; identity guards skip emission rather than misroute.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { GuardianRequestWire } from "@mycadet/gateway-client";

import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { initializeDb } from "../persistence/db-init.js";

let binding: { guardianExternalUserId: string } | null = null;

useGuardianDeliveryRequests(() =>
  binding
    ? [
        {
          channelType: "telegram",
          contactId: "binding-1",
          address: binding.guardianExternalUserId,
          externalChatId: "guardian-chat-1",
          principalId: "prin-guardian",
          status: "active",
        },
      ]
    : [],
);
// No matching conversation, so the card falls back to the user source.
await initializeDb();

const { bridgeQuestionRequestToGuardian } =
  await import("./question-request-guardian-bridge.js");

function makeRequest(
  overrides: Partial<GuardianRequestWire> = {},
): GuardianRequestWire {
  return {
    id: "req-1",
    kind: "pending_question",
    sourceType: "channel",
    sourceChannel: "telegram",
    sourceConversationId: "conv-1",
    requesterExternalUserId: "tg-guardian",
    requesterChatId: "chat-1",
    guardianExternalUserId: "tg-guardian",
    guardianPrincipalId: "prin-guardian",
    callSessionId: null,
    pendingQuestionId: null,
    questionText: "Which fruit?",
    requestCode: "ABC123",
    toolName: null,
    inputDigest: null,
    commandPreview: null,
    riskLevel: null,
    activityText: null,
    executionTarget: null,
    requesterSignals: null,
    requestTrigger: null,
    status: "pending",
    answerText: null,
    decidedByExternalUserId: null,
    decidedByPrincipalId: null,
    followupState: null,
    expiresAt: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

const trustContext: TrustContext = {
  trustClass: "guardian",
  sourceChannel: "telegram",
  guardianPrincipalId: "prin-guardian",
  guardianExternalUserId: "tg-guardian",
  requesterExternalUserId: "tg-guardian",
  requesterChatId: "chat-1",
};

const question = {
  id: "q1",
  question: "Which fruit?",
  options: [
    { id: "apple", label: "Apple" },
    { id: "banana", label: "Banana" },
  ],
};

beforeEach(() => {
  clearSignals();

  binding = { guardianExternalUserId: "tg-guardian" };
});

describe("bridgeQuestionRequestToGuardian", () => {
  test("emits a DELIVERABLE guardian.question signal carrying the options", async () => {
    const result = await bridgeQuestionRequestToGuardian({
      guardianRequest: makeRequest(),
      trustContext,
      conversationId: "conv-1",
      question,
    });

    expect(result).toMatchObject({ bridged: true });
    const signals = recordedSignals("guardian.question");
    expect(signals).toHaveLength(1);
    const signal = signals[0];
    expect(signal.sourceContextId).toBe("conv-1");
    // REGRESSION PIN: visibleInSourceNow is a hard suppression pre-gate in
    // emitNotificationSignal. The question card is the channel's ONLY way to
    // display the parked prompt — a true here silently suppresses every
    // question card and the tool hangs until the prompt timeout.
    expect(signal.attentionHints.visibleInSourceNow).toBe(false);
    expect(signal.contextPayload).toMatchObject({
      requestKind: "pending_question",
      requestId: "req-1",
      questionText: "Which fruit?",
      options: [
        { id: "apple", label: "Apple" },
        { id: "banana", label: "Banana" },
      ],
    });
  });

  test("skips emission when no guardian binding exists for the channel", async () => {
    binding = null;
    const result = await bridgeQuestionRequestToGuardian({
      guardianRequest: makeRequest(),
      trustContext,
      conversationId: "conv-1",
      question,
    });
    expect(result).toMatchObject({
      skipped: true,
      reason: "no_guardian_binding",
    });
    expect(recordedSignals()).toEqual([]);
  });

  test("skips emission when the binding identity no longer matches (rebind guard)", async () => {
    binding = { guardianExternalUserId: "tg-someone-else" };
    const result = await bridgeQuestionRequestToGuardian({
      guardianRequest: makeRequest(),
      trustContext,
      conversationId: "conv-1",
      question,
    });
    expect(result).toMatchObject({
      skipped: true,
      reason: "binding_identity_mismatch",
    });
    expect(recordedSignals()).toEqual([]);
  });
});
