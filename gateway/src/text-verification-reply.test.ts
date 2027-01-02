import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { hashVerificationSecret } from "@mycadet/gateway-client";

await import("./__tests__/test-preload.js");
const { getGatewayDb, initGatewayDb, resetGatewayDb } =
  await import("./db/connection.js");
const { channelVerificationSessions } = await import("./db/schema.js");
const { createOutboundSession } = await import("./db/session-store.js");
const { tryTextVerificationIntercept } =
  await import("./verification/text-verification.js");

const CHANNEL = "telegram";
const ACTOR = "777000";
const CODE = "123456";
function interceptParams(overrides: Record<string, unknown> = {}) {
  return {
    sourceChannel: CHANNEL,
    messageContent: CODE,
    actorExternalUserId: ACTOR,
    actorChatId: ACTOR,

    ...overrides,
  };
}

beforeAll(async () => {
  await initGatewayDb();
});

beforeEach(() => {
  getGatewayDb().delete(channelVerificationSessions).run();
  createOutboundSession({
    id: "session-1",
    channel: CHANNEL,
    challengeHash: hashVerificationSecret(CODE),
    expiresAt: Date.now() + 10 * 60 * 1000,
    status: "awaiting_response",
    expectedExternalUserId: ACTOR,
    identityBindingStatus: "bound",
    destinationAddress: ACTOR,
    verificationPurpose: "trusted_contact",
  });
});

afterAll(() => {
  resetGatewayDb();
});

describe("text verification reply", () => {
  test("a wrong code returns a generic failure", async () => {
    const result = await tryTextVerificationIntercept(
      interceptParams({ messageContent: "654321", isDirectMessage: true }),
    );

    expect(result).toMatchObject({
      intercepted: true,
      pendingReplyText: "The verification code is invalid or has expired.",
    });
  });

  test("a code posted in a room is answered with where to send it", async () => {
    const result = await tryTextVerificationIntercept(
      interceptParams({ actorChatId: "-100200300", isDirectMessage: false }),
    );
    expect(result.intercepted).toBe(true);
    if (result.intercepted) {
      expect(result.pendingReplyText).toContain("direct message");
      expect(result.pendingReplyText).not.toContain(CODE);
    }
  });
});
