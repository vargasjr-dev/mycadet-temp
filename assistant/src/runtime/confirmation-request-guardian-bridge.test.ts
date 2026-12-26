/**
 * Tests for the confirmation-request -> guardian.question notification bridge.
 *
 * Verifies that:
 * 1. Trusted-contact confirmation_requests emit guardian.question notifications
 * 2. Delivery rows are persisted for guardian destinations
 * 3. Guardian and unknown actor sessions are correctly skipped
 * 4. Missing guardian binding causes a skip
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import {
  clearSignals,
  recordedSignals,
  signalDeliveries,
} from "../__tests__/helpers/notifications.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { mockHttp } from "../__tests__/requests-mock.js";
useMemorySecureKeys({ "credential/telegram/bot_token": "test-token" });
// The bridge records deliveries through the gateway client; serve that
// surface from the in-memory sim the assertions read.
import {
  bridgeState,
  useGuardianRequestStore,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";

useGuardianRequestStore();
useGuardianDeliveryRequests(() => [
  {
    channelType: "telegram",
    contactId: "binding-1",
    address: "guardian-1",
    externalChatId: "guardian-chat-1",
    principalId: "test-principal-id",
    status: "active",
  },
]);

import type { SimGuardianRequest } from "../__tests__/guardian-gateway-sim.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { initializeDb } from "../persistence/db-init.js";
import { bridgeConfirmationRequestToGuardian as bridge } from "./confirmation-request-guardian-bridge.js";

await initializeDb();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeGuardianRequest(overrides: Partial<SimGuardianRequest> = {}) {
  return bridgeState.seedRequest({
    id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "tool_approval",
    sourceType: "channel",
    sourceChannel: "telegram",
    sourceConversationId: "conv-1",
    requesterExternalUserId: "requester-1",
    guardianExternalUserId: "guardian-1",
    guardianPrincipalId: "test-principal-id",
    toolName: "bash",
    status: "pending",
    expiresAt: Date.now() + 5 * 60 * 1000,
    ...overrides,
  });
}

function makeTrustedContactContext(
  overrides: Partial<TrustContext> = {},
): TrustContext {
  return {
    sourceChannel: "telegram",
    trustClass: "trusted_contact",
    guardianExternalUserId: "guardian-1",
    guardianChatId: "guardian-chat-1",
    requesterExternalUserId: "requester-1",
    requesterChatId: "requester-chat-1",
    requesterIdentifier: "@requester",
    ...overrides,
  };
}

// ===========================================================================
// TESTS
// ===========================================================================

describe("bridgeConfirmationRequestToGuardian", () => {
  beforeEach(() => {
    bridgeState.reset();
    clearSignals();
    seedHistory("conv-1", []);
    mockHttp().on("api.telegram.org", () =>
      Response.json({ ok: true, result: { message_id: 123 } }),
    );
  });

  test("emits guardian.question for trusted-contact sessions", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext = makeTrustedContactContext();

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("bridged" in result && result.bridged).toBe(true);
    expect(recordedSignals()).toHaveLength(1);
    expect(recordedSignals()[0].sourceEventName).toBe("guardian.question");
    expect(recordedSignals()[0].sourceChannel).toBe("telegram");
    expect(recordedSignals()[0].sourceContextId).toBe("conv-1");
    // The in-app card is pinned to the conversation the confirmation was
    // emitted in — never left to LLM conversation routing.
    expect(signalDeliveries()).toContainEqual(
      expect.objectContaining({ channel: "cadet", conversationId: "conv-1" }),
    );

    const payload = jsonObjectSchema.parse(recordedSignals()[0].contextPayload);
    expect(payload.requestId).toBe(guardianRequest.id);
    expect(payload.requestCode).toBe(guardianRequest.requestCode);
    expect(payload.toolName).toBe("bash");
    expect(payload.requesterExternalUserId).toBe("requester-1");
    expect(payload.requesterIdentifier).toBe("@requester");
  });

  test("skips guardian actor sessions (self-approve)", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext: TrustContext = {
      sourceChannel: "telegram",
      trustClass: "guardian",
      guardianExternalUserId: "guardian-1",
    };

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("skipped" in result && result.skipped).toBe(true);
    if ("skipped" in result) {
      expect(result.reason).toBe("not_bridgeable_trust_class");
    }
    expect(recordedSignals()).toHaveLength(0);
  });

  test("skips unknown actor sessions", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext: TrustContext = {
      sourceChannel: "telegram",
      trustClass: "unknown",
    };

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("skipped" in result && result.skipped).toBe(true);
    if ("skipped" in result) {
      expect(result.reason).toBe("not_bridgeable_trust_class");
    }
    expect(recordedSignals()).toHaveLength(0);
  });

  test("skips when guardian identity is missing", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext = makeTrustedContactContext({
      guardianExternalUserId: undefined,
    });

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("skipped" in result && result.skipped).toBe(true);
    if ("skipped" in result) {
      expect(result.reason).toBe("missing_guardian_identity");
    }
    expect(recordedSignals()).toHaveLength(0);
  });

  test("skips when no guardian binding exists for channel", async () => {
    const guardianRequest = makeGuardianRequest({ sourceChannel: "phone" });
    const trustContext = makeTrustedContactContext({
      sourceChannel: "phone",
    });

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("skipped" in result && result.skipped).toBe(true);
    if ("skipped" in result) {
      expect(result.reason).toBe("no_guardian_binding");
    }
    expect(recordedSignals()).toHaveLength(0);
  });

  test("sets correct attention hints for urgency", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext = makeTrustedContactContext();

    await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    const hints = jsonObjectSchema.parse(recordedSignals()[0].attentionHints);
    expect(hints.requiresAction).toBe(true);
    expect(hints.urgency).toBe("high");
    expect(hints.isAsyncBackground).toBe(false);
    expect(hints.visibleInSourceNow).toBe(false);
  });

  test("uses dedupe key scoped to guardian request ID", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext = makeTrustedContactContext();

    await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect(recordedSignals()[0].dedupeKey).toBe(
      `tc-confirmation-request:${guardianRequest.id}`,
    );
  });

  test("creates cadet delivery row via onConversationCreated callback", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext = makeTrustedContactContext();

    await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    const cadetDelivery = bridgeState.deliveries.find(
      (d) =>
        d.requestId === guardianRequest.id && d.destinationChannel === "cadet",
    );
    expect(cadetDelivery).toBeDefined();
    expect(cadetDelivery?.destinationConversationId).toBe("conv-1");
  });

  test("includes requesterChatId as null when not provided", async () => {
    const guardianRequest = makeGuardianRequest();
    const trustContext = makeTrustedContactContext({
      requesterChatId: undefined,
    });

    await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    const payload = jsonObjectSchema.parse(recordedSignals()[0].contextPayload);
    expect(payload.requesterChatId).toBeNull();
  });

  test("skips when binding guardian identity does not match guardian request guardian", async () => {
    // Create a guardian request where guardianExternalUserId differs from the
    // binding's guardianExternalUserId ('guardian-1').
    const guardianRequest = makeGuardianRequest({
      guardianExternalUserId: "old-guardian-who-was-rebound",
    });
    const trustContext = makeTrustedContactContext();

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("skipped" in result && result.skipped).toBe(true);
    if ("skipped" in result) {
      expect(result.reason).toBe("binding_identity_mismatch");
    }
    expect(recordedSignals()).toHaveLength(0);
  });

  test("does not skip when guardian request guardian identity is null", async () => {
    // When guardianExternalUserId is null on the guardian request (e.g. desktop
    // flow), the identity check should be skipped and the bridge should proceed.
    const guardianRequest = makeGuardianRequest({
      guardianExternalUserId: null,
    });
    const trustContext = makeTrustedContactContext();

    const result = await bridgeConfirmationRequestToGuardian({
      guardianRequest,
      trustContext,
      conversationId: "conv-1",
      toolName: "bash",
    });

    expect("bridged" in result && result.bridged).toBe(true);
    expect(recordedSignals()).toHaveLength(1);
  });
});

async function bridgeConfirmationRequestToGuardian(
  input: Parameters<typeof bridge>[0],
) {
  const result = await bridge(input);
  if ("bridged" in result && result.bridged) {
    await waitFor(
      () =>
        bridgeState.deliveries.some(
          (d) =>
            d.requestId === input.guardianRequest.id &&
            d.destinationChannel === "telegram",
        ),
      { timeoutMs: 2000 },
    );
  }
  return result;
}
