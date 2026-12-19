import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";
import { IpcCallError } from "@mycadet/gateway-client/ipc-client";

import * as sessions from "../../channels/gateway-verification-sessions.js";
import * as reader from "../../contacts/guardian-delivery-reader.js";
import * as notifications from "../../contacts/notify-contacts-changed.js";
import * as configChannels from "../../daemon/handlers/config-channels.js";
import * as gateway from "../../ipc/gateway-client.js";
import * as outbound from "../verification-outbound-actions.js";
import {
  handleCreateVerificationSession,
  ROUTES,
} from "./channel-verification-routes.js";
import { ConflictError, TooManyRequestsError } from "./errors.js";

type IpcCall = { method: string; params?: Record<string, unknown> };

const ipcCalls: IpcCall[] = [];
let ipcError: Error | undefined;

const ipcCallPersistentMock = mock(
  async (
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    ipcCalls.push({ method, params });
    if (ipcError) {
      throw ipcError;
    }
    return {
      ok: true,
      didWrite: true,
      channel: {
        id:
          typeof params?.contactChannelId === "string"
            ? params.contactChannelId
            : "ch1",
        contactId: "c1",
        type: "telegram",
        address: "addr",
        status: "revoked",
        revokedReason:
          typeof params?.reason === "string" ? params.reason : null,
      },
    };
  },
);

// Session teardown — assert these still run on every revoke.
const cancelOutboundMock = mock(async (_args: { channel: string }) => ({
  success: true,
}));
const revokePendingSessionsMock = mock(async (_channel: string) => {});
let guardianBinding: {
  guardianExternalUserId: string;
  guardianDeliveryChatId?: string;
} | null = null;
const actualVerificationService =
  await import("../channel-verification-service.js");
mock.module("../channel-verification-service.js", () => ({
  ...actualVerificationService,
  getGuardianBinding: mock(() => guardianBinding),
}));

// Contact-store lookup that resolves the guardian's channel to downgrade. The
// channel carries the type/address/externalChatId the gateway delivery is
// matched against (see deliveryForChannel).
let contactChannel: {
  id: string;
  status: string;
  type: string;
  address: string;
  externalChatId: string;
} | null = null;
const actualContactStore = await import("../../contacts/contact-store.js");
mock.module("../../contacts/contact-store.js", () => ({
  ...actualContactStore,
  updateChannelStatus: (...args: unknown[]) => {
    updateChannelStatusCalls.push(args);
    return null;
  },
  findContactChannel: mock(() =>
    contactChannel ? { channel: contactChannel, contact: { id: "c1" } } : null,
  ),
}));

// Gateway delivery (ACL source of truth). The revoke gate relays only when the
// matching delivery is live (active/pending/unverified); already-revoked or a
// missing delivery short-circuits the relay.
let guardianDeliveries: GuardianDelivery[] | null = null;
// Contact-change notification — fired explicitly on relay success so open
// client views stop showing the channel as active after the gateway
// dual-writes it to "revoked".
const notifyContactsChangedMock = mock(() => {});
/**
 * Tests for the trusted-contact branch of the channel-verification create
 * route.
 *
 * Pins the invariant that the trusted-contact create path performs no
 * assistant-side activation write (no `updateChannelStatus`): it only creates an
 * outbound session and sends a code. The verified outcome flows exclusively
 * through the inbound gateway code-match path, so it is never double-written.
 */

const verifyTrustedContactCalls: Array<[string, string]> = [];
let verifyTrustedContactImpl: (
  contactChannelId: string,
  assistantId: string,
) => ReturnType<typeof configChannels.verifyTrustedContact> = async () => ({
  success: true,
});

const updateChannelStatusCalls: unknown[] = [];
beforeEach(() => {
  spyOn(gateway, "ipcCallPersistent").mockImplementation(ipcCallPersistentMock);
  verifyTrustedContactCalls.length = 0;
  updateChannelStatusCalls.length = 0;
  ipcCalls.length = 0;
  ipcError = undefined;
  verifyTrustedContactImpl = async () => ({ success: true });
});

afterEach(() => mock.restore());

describe("handleCreateVerificationSession — trusted_contact", () => {
  beforeEach(() => {
    spyOn(configChannels, "verifyTrustedContact").mockImplementation(
      async (id, assistantId) => {
        verifyTrustedContactCalls.push([id, assistantId]);
        return verifyTrustedContactImpl(id, assistantId);
      },
    );
  });
  test("sends the verification session without writing the activation outcome assistant-side", async () => {
    verifyTrustedContactImpl = async () => ({
      success: true,
      verificationSessionId: "sess-1",
      expiresAt: Date.now() + 600_000,
      sendCount: 1,
      channel: "phone",
    });

    const result = await handleCreateVerificationSession({
      body: { purpose: "trusted_contact", contactChannelId: "cc-1" },
    });

    expect(result).toMatchObject({
      success: true,
      verificationSessionId: "sess-1",
    });
    expect(verifyTrustedContactCalls).toEqual([["cc-1", expect.any(String)]]);

    // No assistant-side activation outcome write on the create path — the
    // outcome flows through the inbound gateway code-match path instead.
    expect(updateChannelStatusCalls).toEqual([]);
  });

  test("does not double-write the outcome via the gateway relay on the create path", async () => {
    verifyTrustedContactImpl = async () => ({
      success: true,
      verificationSessionId: "sess-2",
      channel: "telegram",
    });

    await handleCreateVerificationSession({
      body: { purpose: "trusted_contact", contactChannelId: "cc-2" },
    });

    // The activation outcome is owned by the inbound gateway path; the create
    // path must not relay a `mark_channel_verified` write (no double-write).
    expect(
      ipcCalls.filter(({ method }) => method === "mark_channel_verified"),
    ).toEqual([]);
  });

  test("propagates an already-verified short-circuit as a ConflictError (no silent success)", async () => {
    verifyTrustedContactImpl = async () => ({
      success: false,
      error: "already_verified",
      message: "Channel is already verified",
    });

    await expect(
      handleCreateVerificationSession({
        body: { purpose: "trusted_contact", contactChannelId: "cc-3" },
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    expect(updateChannelStatusCalls).toEqual([]);
  });

  test("propagates a rate-limit failure rather than silently succeeding", async () => {
    verifyTrustedContactImpl = async () => ({
      success: false,
      error: "rate_limited",
      message: "Too many attempts",
    });

    await expect(
      handleCreateVerificationSession({
        body: { purpose: "trusted_contact", contactChannelId: "cc-4" },
      }),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  test("a failure in the trusted-contact path propagates, never a silent success", async () => {
    verifyTrustedContactImpl = async () => {
      throw new Error("gateway relay failed");
    };

    await expect(
      handleCreateVerificationSession({
        body: { purpose: "trusted_contact", contactChannelId: "cc-5" },
      }),
    ).rejects.toThrow("gateway relay failed");

    expect(updateChannelStatusCalls).toEqual([]);
  });
});

const revokeHandler = ROUTES.find(
  (r) => r.operationId === "channel_verification_sessions_revoke",
)!.handler;

describe("verification revoke relay", () => {
  beforeEach(() => {
    spyOn(reader, "getGuardianDelivery").mockImplementation(async (input) => {
      if (!guardianDeliveries || !input?.channelTypes) {
        return guardianDeliveries;
      }
      return guardianDeliveries.filter((g) =>
        input.channelTypes!.includes(g.channelType),
      );
    });
    spyOn(outbound, "cancelOutbound").mockImplementation(cancelOutboundMock);
    spyOn(sessions, "revokePendingSessions").mockImplementation(
      revokePendingSessionsMock,
    );
    spyOn(notifications, "notifyContactsChanged").mockImplementation(
      notifyContactsChangedMock,
    );
    ipcError = undefined;
    guardianBinding = {
      guardianExternalUserId: "guardian-user",
      guardianDeliveryChatId: "chat-1",
    };
    contactChannel = {
      id: "ch1",
      status: "active",
      type: "telegram",
      address: "guardian-user",
      externalChatId: "chat-1",
    };
    // Gateway delivery is live by default, so the revoke relay fires.
    guardianDeliveries = [
      {
        channelType: "telegram",
        contactId: "c1",
        address: "guardian-user",
        externalChatId: "chat-1",
        status: "active",
        verifiedAt: 1700000000,
      },
    ];
    ipcCallPersistentMock.mockClear();
    cancelOutboundMock.mockClear();
    revokePendingSessionsMock.mockClear();
    notifyContactsChangedMock.mockClear();
  });

  test("relays the downgrade outcome to the gateway and tears down sessions locally", async () => {
    const result = await revokeHandler({
      body: { channel: "telegram" },
    });

    // ACL downgrade relayed to the gateway (source of truth).
    expect(ipcCalls).toEqual([
      {
        method: "mark_channel_revoked",
        params: {
          contactChannelId: "ch1",
          reason: "guardian_binding_revoked",
        },
      },
    ]);

    // Session teardown stays assistant-side.
    expect(cancelOutboundMock).toHaveBeenCalledTimes(1);
    expect(revokePendingSessionsMock).toHaveBeenCalledTimes(1);

    // Invalidation emitted explicitly on relay success.
    expect(notifyContactsChangedMock).toHaveBeenCalledTimes(1);

    expect(result).toMatchObject({ success: true, bound: false });
  });

  test("emits the invalidation on a successful relay", async () => {
    await revokeHandler({ body: { channel: "telegram" } });

    expect(ipcCalls).toHaveLength(1);
    expect(notifyContactsChangedMock).toHaveBeenCalledTimes(1);
  });

  test("malformed gateway response surfaces as an error", async () => {
    // Deliberately malformed shape: must fail schema validation, not pass.
    ipcCallPersistentMock.mockImplementationOnce(async () => ({ ok: "nope" }));

    let thrown: unknown;
    try {
      await revokeHandler({ body: { channel: "telegram" } });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeDefined();
    // Invalidation must not fire when the relay response is invalid.
    expect(notifyContactsChangedMock).not.toHaveBeenCalled();
  });

  test("ok: false gateway response surfaces as an error", async () => {
    ipcCallPersistentMock.mockImplementationOnce(async (_m, params) => ({
      ok: false,
      didWrite: false,
      channel: {
        id:
          typeof params?.contactChannelId === "string"
            ? params.contactChannelId
            : "ch1",
        contactId: "c1",
        type: "telegram",
        address: "addr",
        status: "active",
        revokedReason: "still_active",
      },
    }));

    let thrown: unknown;
    try {
      await revokeHandler({ body: { channel: "telegram" } });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeDefined();
    expect(notifyContactsChangedMock).not.toHaveBeenCalled();
  });

  test("guardian guard rejection from the gateway surfaces as an error", async () => {
    ipcError = new IpcCallError("Cannot downgrade a guardian channel.", {
      statusCode: 409,
      errorCode: "CONFLICT",
    });

    let thrown: unknown;
    try {
      await revokeHandler({ body: { channel: "telegram" } });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toMatchObject({ statusCode: 409 });
    // Session teardown ran before the relay rejected.
    expect(cancelOutboundMock).toHaveBeenCalledTimes(1);
    expect(revokePendingSessionsMock).toHaveBeenCalledTimes(1);
  });

  test("no binding present: tears down sessions and skips the relay", async () => {
    guardianBinding = null;

    const result = await revokeHandler({
      body: { channel: "telegram" },
    });

    expect(ipcCalls).toEqual([]);
    expect(cancelOutboundMock).toHaveBeenCalledTimes(1);
    expect(revokePendingSessionsMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, bound: false });
  });

  test("skips the relay when the gateway delivery is already revoked", async () => {
    // The gateway (source of truth) already shows the channel revoked, so the
    // redundant relay is skipped even though session/binding teardown runs.
    guardianDeliveries = [
      {
        channelType: "telegram",
        contactId: "c1",
        address: "guardian-user",
        externalChatId: "chat-1",
        status: "revoked",
        verifiedAt: 1700000000,
      },
    ];

    await revokeHandler({ body: { channel: "telegram" } });

    expect(ipcCalls).toEqual([]);
    expect(cancelOutboundMock).toHaveBeenCalledTimes(1);
    expect(revokePendingSessionsMock).toHaveBeenCalledTimes(1);
  });
});
