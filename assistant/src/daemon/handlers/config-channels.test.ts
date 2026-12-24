import { beforeEach, describe, expect, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

import { useGuardianDeliveryRequests } from "../../__tests__/helpers/guardian-delivery-requests.js";
import { useGatewayRequests } from "../../__tests__/requests-mock.js";

let mockGuardians: GuardianDelivery[] | null = null;
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import { upsertContact } from "../../contacts/contact-store.js";
useWorkspaceDatabase();
let mockGwContactChannels: Array<{
  id: string;
  status: string;
  verifiedAt: number | null;
}> | null = null;

useGuardianDeliveryRequests(() => mockGuardians);

const gateway = useGatewayRequests();
beforeEach(() => {
  upsertContact({
    id: "contact-1",
    displayName: "Pat",
    channels: [
      {
        id: "ch-1",
        type: "telegram",
        address: "user-123",
        externalChatId: "chat-123",
        isPrimary: true,
      },
    ],
  });
  gateway.on("verification_sessions_find_active", () => null);
  gateway.on("verification_sessions_count_recent_sends", { count: 0 });
  gateway.on("verification_sessions_create_outbound", () => ({
    sessionId: "sess",
    secret: "code",
    challengeHash: "hash",
    expiresAt: Date.now() + 1000,
    ttlSeconds: 600,
  }));
  gateway.on("verification_sessions_update_delivery", { ok: true });
  gateway.on("verification_sessions_revoke_pending", { ok: true });
  gateway.on("contacts_get_rich", () => {
    if (mockGwContactChannels == null) {
      return null;
    }
    return {
      ok: true,
      contact: {
        id: "contact-1",
        displayName: "Pat",
        role: "contact",
        interactionCount: 0,
        createdAt: 0,
        updatedAt: 0,
        channels: mockGwContactChannels.map((c) => ({
          id: c.id,
          contactId: "contact-1",
          type: "telegram",
          address: "user-123",
          isPrimary: true,
          externalUserId: null,
          status: c.status,
          policy: "allow",
          verifiedAt: c.verifiedAt,
          verifiedVia: null,
          lastSeenAt: null,
          interactionCount: 0,
          lastInteraction: null,
          revokedReason: null,
          blockedReason: null,
        })),
      },
    };
  });
  gateway.on("mark_channel_revoked", {
    ok: true,
    didWrite: true,
    channel: {
      id: "ch-1",
      contactId: "contact-1",
      type: "telegram",
      address: "user-123",
      status: "revoked",
      revokedReason: "guardian_binding_revoked",
    },
  });
});

import {
  revokeVerificationForChannel,
  verifyTrustedContact,
} from "./config-channels.js";

function delivery(overrides: Partial<GuardianDelivery> = {}): GuardianDelivery {
  return {
    channelType: "telegram",
    contactId: "contact-1",
    address: "user-123",
    externalChatId: "chat-123",
    status: "active",
    verifiedAt: 1700000000,
    ...overrides,
  };
}

describe("revokeVerificationForChannel", () => {
  beforeEach(() => {
    mockGuardians = null;
  });

  test("relays mark_channel_revoked when the gateway delivery is live", async () => {
    mockGuardians = [delivery({ status: "active" })];
    await revokeVerificationForChannel("telegram");
    expect(gateway.calls().map((c) => c.method)).toContain(
      "mark_channel_revoked",
    );
  });

  test("skips a redundant revoke when the gateway delivery is already revoked", async () => {
    // The gateway (SoT) says revoked — the gate must follow the gateway and
    // not relay regardless of local state.

    mockGuardians = [delivery({ status: "revoked" })];
    await revokeVerificationForChannel("telegram");
    expect(gateway.calls().map((c) => c.method)).not.toContain(
      "mark_channel_revoked",
    );
  });

  test("skips the relay when the gateway has no delivery for the channel", async () => {
    mockGuardians = [];
    await revokeVerificationForChannel("telegram");
    expect(gateway.calls().map((c) => c.method)).not.toContain(
      "mark_channel_revoked",
    );
  });

  test("skips the relay when the gateway is unreachable", async () => {
    mockGuardians = null;
    await revokeVerificationForChannel("telegram");
    expect(gateway.calls().map((c) => c.method)).not.toContain(
      "mark_channel_revoked",
    );
  });
});

describe("verifyTrustedContact already-verified gate", () => {
  beforeEach(() => {
    mockGuardians = null;
    mockGwContactChannels = null;
  });

  test("short-circuits when the gateway contact channel is active and verified", async () => {
    // Arbitrary trusted contact (non-guardian) — read from the contact-channel
    // gateway read, which covers all contacts.
    mockGwContactChannels = [
      { id: "ch-1", status: "active", verifiedAt: 1700000000 },
    ];
    const result = await verifyTrustedContact("ch-1", "assistant-1");
    expect(result.success).toBe(false);
    expect(result.error).toBe("already_verified");
  });

  test("does not short-circuit when the gateway channel has no verifiedAt", async () => {
    // The gateway channel is unverified — proceed regardless of local state.

    mockGwContactChannels = [
      { id: "ch-1", status: "pending", verifiedAt: null },
    ];
    const result = await verifyTrustedContact("ch-1", "assistant-1");
    expect(result.error).not.toBe("already_verified");
  });

  test("does not short-circuit when the gateway has no matching channel", async () => {
    mockGwContactChannels = [];
    const result = await verifyTrustedContact("ch-1", "assistant-1");
    expect(result.error).not.toBe("already_verified");
  });
});
