import { beforeEach, describe, expect, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";
import { ChannelId } from "@mycadet/service-contracts/channels";

import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";

// Gateway guardian-delivery list: null = couldn't determine (gateway
// unreachable), [] = authoritatively no guardian, one active entry = bound.
let mockGuardianList: GuardianDelivery[] | null = [];

useGuardianDeliveryRequests(() => mockGuardianList);

const { resolveLocalPrincipalTrustContext } =
  await import("./local-principal-trust.js");
const SOURCE_CHANNEL: ChannelId = "cadet";
const CONVERSATION_ID = "conv-1";
const GUARDIAN_PRINCIPAL_ID = "principal-guardian";
const GUARDIAN_ADDRESS = "guardian-address";
const GUARDIAN_CHAT_ID = "guardian-chat";

describe("resolveLocalPrincipalTrustContext", () => {
  beforeEach(() => {
    mockGuardianList = [];
  });

  test("principal matching the gateway guardian → guardian ctx", async () => {
    mockGuardianList = [
      {
        channelType: "cadet",
        contactId: "contact-1",
        principalId: GUARDIAN_PRINCIPAL_ID,
        address: GUARDIAN_ADDRESS,
        externalChatId: GUARDIAN_CHAT_ID,
        status: "active",
      },
    ];

    const ctx = await resolveLocalPrincipalTrustContext({
      actorPrincipalId: GUARDIAN_PRINCIPAL_ID,
      sourceChannel: SOURCE_CHANNEL,
      conversationExternalId: CONVERSATION_ID,
    });

    expect(ctx.trustClass).toBe("guardian");
    expect(ctx.guardianPrincipalId).toBe(GUARDIAN_PRINCIPAL_ID);
    expect(ctx.guardianExternalUserId).toBe(GUARDIAN_ADDRESS);
    expect(ctx.guardianChatId).toBe(GUARDIAN_CHAT_ID);
    expect(ctx.requesterExternalUserId).toBe(GUARDIAN_PRINCIPAL_ID);
    expect(ctx.requesterChatId).toBe(CONVERSATION_ID);
    expect(ctx.sourceChannel).toBe(SOURCE_CHANNEL);
  });

  test("non-matching principal → unknown ctx", async () => {
    mockGuardianList = [
      {
        channelType: "cadet",
        contactId: "contact-1",
        principalId: GUARDIAN_PRINCIPAL_ID,
        address: GUARDIAN_ADDRESS,
        externalChatId: GUARDIAN_CHAT_ID,
        status: "active",
      },
    ];

    const ctx = await resolveLocalPrincipalTrustContext({
      actorPrincipalId: "principal-other",
      sourceChannel: SOURCE_CHANNEL,
      conversationExternalId: CONVERSATION_ID,
    });

    expect(ctx.trustClass).toBe("unknown");
    expect(ctx.requesterExternalUserId).toBe("principal-other");
    expect(ctx.requesterChatId).toBe(CONVERSATION_ID);
    expect(ctx.sourceChannel).toBe(SOURCE_CHANNEL);
    expect(ctx.guardianPrincipalId).toBeUndefined();
  });

  test("empty guardian list → unknown ctx", async () => {
    mockGuardianList = [];

    const ctx = await resolveLocalPrincipalTrustContext({
      actorPrincipalId: GUARDIAN_PRINCIPAL_ID,
      sourceChannel: SOURCE_CHANNEL,
      conversationExternalId: CONVERSATION_ID,
    });

    expect(ctx.trustClass).toBe("unknown");
  });

  test("null guardian list (gateway unreachable) → unknown (fail closed)", async () => {
    mockGuardianList = null;

    const ctx = await resolveLocalPrincipalTrustContext({
      actorPrincipalId: GUARDIAN_PRINCIPAL_ID,
      sourceChannel: SOURCE_CHANNEL,
      conversationExternalId: CONVERSATION_ID,
    });

    expect(ctx.trustClass).toBe("unknown");
    expect(ctx.requesterExternalUserId).toBe(GUARDIAN_PRINCIPAL_ID);
  });
});
