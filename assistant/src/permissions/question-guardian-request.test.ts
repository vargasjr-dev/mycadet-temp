/**
 * Tests for the ask_question → guardian-request promotion gating
 * (`question-guardian-request.ts`): promotes only single-question batches
 * asked by the guardian on a card-capable channel, reconciles a prompt that
 * resolved before the row landed, and never throws.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useGuardianRequests } from "../__tests__/guardian-gateway-sim.js";
import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { mockTrustContext } from "../__tests__/helpers/mock-actor-context.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";
import type { QuestionRequestEvent } from "../api/events/question-request.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  clear as clearPendingInteractions,
  register as registerPendingInteraction,
  resolvePendingInteraction,
} from "../runtime/pending-interactions.js";

await initializeDb();

afterEach(() => clearPendingInteractions());

const sim = useGuardianRequests();
const gateway = useGatewayRequests();
import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
useGuardianDeliveryRequests(() => [
  {
    channelType: "telegram",
    contactId: "binding-1",
    address: "tg-guardian",
    externalChatId: "chat-1",
    principalId: "prin-guardian",
    status: "active",
  },
]);

const registry = useConversationRegistry();
function registerRequester(trustContext: TrustContext) {
  registry.register("conv-1", { trustContext, assistantId: "self" });
}

const { createGuardianRequestForQuestion, settlePromotedQuestionRequest } =
  await import("./question-guardian-request.js");

/** Let the settle helper's fire-and-forget chain drain. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

const entry = {
  id: "q1",
  question: "Which fruit?",
  options: [
    { id: "apple", label: "Apple" },
    { id: "banana", label: "Banana" },
  ],
};

function makeEvent(
  overrides: Partial<QuestionRequestEvent> = {},
): QuestionRequestEvent {
  return {
    type: "question_request",
    requestId: "req-1",
    questions: [entry],
    question: entry.question,
    options: entry.options,
    conversationId: "conv-1",
    ...overrides,
  };
}

function guardianTrustContext(
  overrides: Partial<TrustContext> = {},
): TrustContext {
  return mockTrustContext({
    trustClass: "guardian",
    sourceChannel: "telegram",
    guardianPrincipalId: "prin-guardian",
    guardianExternalUserId: "tg-guardian",
    requesterExternalUserId: "tg-guardian",
    requesterChatId: "chat-1",
    ...overrides,
  });
}

beforeEach(() => {
  clearSignals();

  registerRequester(guardianTrustContext());
  registerPendingInteraction("req-1", { kind: "question" });
});

describe("createGuardianRequestForQuestion gating", () => {
  test("promotes a guardian's single question on a card-capable channel and bridges it", async () => {
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");

    expect(gateway.callCount("guardian_requests_create")).toBe(1);
    expect(gateway.lastCall("guardian_requests_create")?.params).toMatchObject({
      id: "req-1",
      kind: "pending_question",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianPrincipalId: "prin-guardian",
      questionText: "Which fruit?",
      status: "pending",
    });
    await waitFor(() => recordedSignals("guardian.question").length === 1);
    expect(recordedSignals("guardian.question")[0]).toMatchObject({
      sourceContextId: "conv-1",
      contextPayload: { requestId: "req-1", questionText: entry.question },
    });
    expect(gateway.callCount("guardian_requests_expire")).toBe(0);
  });

  test("skips multi-question batches", async () => {
    await createGuardianRequestForQuestion(
      makeEvent({
        questions: [entry, { ...entry, id: "q2", question: "Which size?" }],
      }),
      "conv-1",
    );
    expect(gateway.callCount("guardian_requests_create")).toBe(0);
  });

  test("skips non-guardian turns", async () => {
    registerRequester(guardianTrustContext({ trustClass: "trusted_contact" }));
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");
    expect(gateway.callCount("guardian_requests_create")).toBe(0);
  });

  test("skips channels without question-card delivery (whatsapp, cadet)", async () => {
    registerRequester(guardianTrustContext({ sourceChannel: "whatsapp" }));
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");
    registerRequester(guardianTrustContext({ sourceChannel: "cadet" }));
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");
    expect(gateway.callCount("guardian_requests_create")).toBe(0);
  });

  test("skips guardian turns with no bound principal", async () => {
    registerRequester(guardianTrustContext({ guardianPrincipalId: undefined }));
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");
    expect(gateway.callCount("guardian_requests_create")).toBe(0);
  });

  test("expires the row instead of bridging when the prompt already resolved", async () => {
    resolvePendingInteraction("req-1", "answered");
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");

    expect(gateway.callCount("guardian_requests_create")).toBe(1);
    expect(gateway.callCount("guardian_requests_expire")).toBe(1);
    expect(recordedSignals("guardian.question")).toHaveLength(0);
  });

  test("never throws when the gateway create fails", async () => {
    gateway.on("guardian_requests_create", new Error("gateway down"));
    await expect(
      createGuardianRequestForQuestion(makeEvent(), "conv-1"),
    ).resolves.toBeUndefined();
  });
});

describe("settlePromotedQuestionRequest", () => {
  test("expires the promoted row and withdraws its cards once", async () => {
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");
    const card = sim.seedDelivery({
      requestId: "req-1",
      destinationChannel: "whatsapp",
    });
    settlePromotedQuestionRequest("req-1");
    await flush();

    expect(gateway.callCount("guardian_requests_expire")).toBe(1);
    expect(gateway.lastCall("guardian_requests_expire")?.params).toEqual({
      id: "req-1",
    });
    await waitFor(() => card.status === "withdrawn");

    // The promotion is consumed: a second settle is a no-op.
    settlePromotedQuestionRequest("req-1");
    await flush();
    expect(gateway.callCount("guardian_requests_expire")).toBe(1);
  });

  test("skips withdrawal when the row was already decided by the pipeline", async () => {
    await createGuardianRequestForQuestion(makeEvent(), "conv-1");
    // The expire CAS missed — the row reads its decided status, meaning the
    // decision primitive already withdrew the cards.
    await sim.updateGuardianRequest("req-1", { status: "approved" });
    settlePromotedQuestionRequest("req-1");
    await flush();

    expect(gateway.callCount("guardian_requests_expire")).toBe(1);
    expect(gateway.callCount("guardian_requests_list_deliveries")).toBe(0);
  });

  test("is a no-op for requests that never promoted", async () => {
    settlePromotedQuestionRequest("req-never-promoted");
    await flush();
    expect(gateway.callCount("guardian_requests_expire")).toBe(0);
    expect(gateway.callCount("guardian_requests_list_deliveries")).toBe(0);
  });
});
