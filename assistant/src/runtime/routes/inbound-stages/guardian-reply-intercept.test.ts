import { beforeEach, describe, expect, test } from "bun:test";

import { useGuardianRequests } from "../../../__tests__/guardian-gateway-sim.js";
import { mockHttp } from "../../../__tests__/requests-mock.js";

// ---------------------------------------------------------------------------
// Mocks — must be set up before importing the module under test
// ---------------------------------------------------------------------------

const sim = useGuardianRequests();
function seedPendingRequest(id: string) {
  sim.seedRequest({
    kind: "tool_approval",
    id,
    guardianExternalUserId: "user-42",
    guardianPrincipalId: "principal-1",
    sourceConversationId: "conv-abc",
  });
}
const { handleGuardianReplyIntercept } =
  await import("./guardian-reply-intercept.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeParams(
  overrides: Partial<Parameters<typeof handleGuardianReplyIntercept>[0]> = {},
) {
  return {
    isDuplicate: false,
    trimmedContent: "approve",
    hasCallbackData: false,
    callbackData: undefined,
    rawSenderId: "user-42",
    canonicalSenderId: "user-42",
    sourceChannel: "slack" as const,
    conversationExternalId: "chat-123",
    conversationId: "conv-abc",
    eventId: "evt-1",
    replyCallbackUrl: "https://gateway/reply",
    trustClass: "guardian",
    guardianPrincipalId: "principal-1",
    approvalConversationGenerator: undefined,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleGuardianReplyIntercept", () => {
  beforeEach(() => {
    mockHttp().on("POST", "https://gateway/reply", { ok: true });
  });

  test("passes a blocked scope when Slack guardian sends message in non-delivery chat", async () => {
    // No delivery-scoped requests for this chat
    // Identity-based lookup would find a pending request in a different chat
    seedPendingRequest("identity-req");

    await handleGuardianReplyIntercept(makeParams({ sourceChannel: "slack" }));

    expect(sim.getRequest("identity-req")?.status).toBe("pending");
  });

  test("preserves identity fallback for non-Slack channels when no deliveries exist", async () => {
    // No delivery-scoped requests for this chat
    seedPendingRequest("identity-req");

    await handleGuardianReplyIntercept(
      makeParams({ sourceChannel: "telegram" }),
    );

    expect(sim.getRequest("identity-req")?.status).toBe("approved");
  });

  test("passes an identity-unioned scoped set when Slack guardian is in delivery chat", async () => {
    seedPendingRequest("delivered-req");
    seedPendingRequest("identity-only-req");
    sim.seedDelivery({
      requestId: "delivered-req",
      destinationChannel: "slack",
      destinationChatId: "chat-123",
    });
    await handleGuardianReplyIntercept(makeParams({ sourceChannel: "slack" }));

    expect(sim.getRequest("delivered-req")?.status).toBe("pending");
    expect(sim.getRequest("identity-only-req")?.status).toBe("pending");
    expect(
      mockHttp()
        .calls()
        .filter((c) => c.url === "https://gateway/reply"),
    ).toHaveLength(1);
  });

  test("skips intercept for non-guardian trust class", async () => {
    const result = await handleGuardianReplyIntercept(
      makeParams({ trustClass: "unknown" }),
    );

    expect(mockHttp().calls()).toHaveLength(0);
    expect(result).toEqual({
      response: null,
      skipApprovalInterception: false,
    });
  });

  test("skips intercept when replyCallbackUrl is missing", async () => {
    const result = await handleGuardianReplyIntercept(
      makeParams({ replyCallbackUrl: undefined }),
    );

    expect(mockHttp().calls()).toHaveLength(0);
    expect(result).toEqual({
      response: null,
      skipApprovalInterception: false,
    });
  });
});
