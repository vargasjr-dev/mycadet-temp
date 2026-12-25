/**
 * Tests for the outbound guardian HTTP control-plane endpoints and the
 * shared action module that backs them.
 *
 * Verifies:
 * - startOutbound / resendOutbound / cancelOutbound return correct result
 *   shapes and stable error codes.
 * - HTTP route handlers (handleCreateVerificationSession / handleResendVerificationSession /
 *   handleCancelVerificationSession) wire through to the shared module and return
 *   appropriate HTTP status codes.
 * - Rate limiting, missing/invalid destination, already_bound, and
 *   no_active_session error paths all produce the expected error codes.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
// ---------------------------------------------------------------------------
// Test isolation: in-memory SQLite via temp directory
// ---------------------------------------------------------------------------
import { useTwilioCalls } from "../__tests__/helpers/twilio-calls.js";
import { useVerificationSessionRequests } from "../__tests__/helpers/verification-sessions-ipc-sim.js";
import {
  resetVerificationSessionsSim,
  updateSessionDelivery,
} from "../__tests__/helpers/verification-sessions-ipc-sim.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import * as discordApi from "../messaging/providers/discord/api.js";
import * as discord from "../messaging/providers/discord/send.js";
import * as slack from "../messaging/providers/slack/send.js";
import * as telegram from "../messaging/providers/telegram-bot/send.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  handleCancelVerificationSession,
  handleCreateVerificationSession,
  handleResendVerificationSession,
} from "./routes/channel-verification-routes.js";
import { BadRequestError } from "./routes/errors.js";
import {
  cancelOutbound,
  resendOutbound,
  startOutbound,
} from "./verification-outbound-actions.js";
const calls = useTwilioCalls();
useVerificationSessionRequests();

useGuardianDeliveryRequests(() => []);

// Initialize the database (creates all tables)
await initializeDb();

afterAll(() => {
  resetDbForTesting();
});

function resetTables(): void {
  resetVerificationSessionsSim();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Reset mutable state between tests
beforeEach(() => {
  resetTables();

  setConfig("telegram", { botUsername: "test_bot" });
});

// ===========================================================================
// Shared action module: startOutbound
// ===========================================================================

describe("startOutbound", () => {
  test("Voice: returns missing_destination when destination is absent", async () => {
    const result = await startOutbound({ channel: "phone" });
    expect(result.success).toBe(false);
    expect(result.error).toBe("missing_destination");
    expect(result.channel).toBe("phone");
  });

  test("Voice: returns invalid_destination for garbage phone number", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "notaphone",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("invalid_destination");
  });

  test("Voice: succeeds with valid E.164 number", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15551234567",
    });
    expect(result.success).toBe(true);
    expect(result.verificationSessionId).toBeDefined();
    expect(result.secret).toBeDefined();
    expect(result.expiresAt).toBeGreaterThan(Date.now());
    expect(result.nextResendAt).toBeGreaterThan(Date.now());
    expect(result.sendCount).toBe(1);
    expect(result.channel).toBe("phone");
  });

  test("Voice: succeeds with loose phone format (parentheses + dashes)", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "(555) 987-6543",
    });
    expect(result.success).toBe(true);
    expect(result.verificationSessionId).toBeDefined();
  });

  test("Telegram: returns missing_destination when absent", async () => {
    const result = await startOutbound({ channel: "telegram" });
    expect(result.success).toBe(false);
    expect(result.error).toBe("missing_destination");
  });

  test("Telegram: succeeds with numeric chat ID", async () => {
    const result = await startOutbound({
      channel: "telegram",
      destination: "123456789",
    });
    expect(result.success).toBe(true);
    expect(result.verificationSessionId).toBeDefined();
    expect(result.secret).toBeDefined();
    expect(result.sendCount).toBe(1);
  });

  test("Telegram: returns invalid_destination for negative (group) chat ID", async () => {
    const result = await startOutbound({
      channel: "telegram",
      destination: "-100123456",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("invalid_destination");
  });

  test("Telegram: returns pending_bootstrap for handle destination", async () => {
    const result = await startOutbound({
      channel: "telegram",
      destination: "@someuser",
    });
    expect(result.success).toBe(true);
    expect(result.telegramBootstrapUrl).toContain(
      "https://t.me/test_bot?start=gv_",
    );
    // Secret should NOT be present in bootstrap response
    expect(result.secret).toBeUndefined();
  });

  test("Telegram: returns no_bot_username when bot not configured", async () => {
    setConfig("telegram", {});
    const result = await startOutbound({
      channel: "telegram",
      destination: "@someuser",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("no_bot_username");
  });

  test("voice: returns missing_destination when absent", async () => {
    const result = await startOutbound({ channel: "phone" });
    expect(result.success).toBe(false);
    expect(result.error).toBe("missing_destination");
  });

  test("voice: returns invalid_destination for garbage", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "badphone",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("invalid_destination");
  });

  test("voice: succeeds with valid phone", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15559876543",
    });
    expect(result.success).toBe(true);
    expect(result.verificationSessionId).toBeDefined();
    expect(result.secret).toBeDefined();
    expect(result.sendCount).toBe(1);
  });

  test("voice: passes originConversationId to startVerificationCall", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15559876543",
      originConversationId: "conv-origin-linkage-test",
    });
    expect(result.success).toBe(true);
    // The voice call should have been invoked with the origin conversation
    await waitFor(() =>
      calls().some(
        (c) =>
          c.verificationSessionId === result.verificationSessionId &&
          !!c.providerCallSid,
      ),
    );
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toMatchObject({
      toNumber: "+15559876543",
      initiatedFromConversationId: "conv-origin-linkage-test",
    });
  });

  test("voice: succeeds without originConversationId", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15551119999",
    });
    expect(result.success).toBe(true);
    await waitFor(() =>
      calls().some(
        (c) =>
          c.verificationSessionId === result.verificationSessionId &&
          !!c.providerCallSid,
      ),
    );
    expect(calls()).toHaveLength(1);
  });

  test("email channel creates outbound session", async () => {
    const result = await startOutbound({
      channel: "email",
      destination: "user@example.com",
    });
    expect(result.success).toBe(true);
    expect(result.channel).toBe("email");
  });
});

// ===========================================================================
// Shared action module: resendOutbound
// ===========================================================================

describe("resendOutbound", () => {
  test("returns no_active_session when no session exists", async () => {
    const result = await resendOutbound({ channel: "phone" });
    expect(result.success).toBe(false);
    expect(result.error).toBe("no_active_session");
  });

  test("Voice: succeeds when an active session exists and cooldown has passed", async () => {
    // Start a session first
    const startResult = await startOutbound({
      channel: "phone",
      destination: "+15551112222",
    });
    expect(startResult.success).toBe(true);

    // Manually update delivery to set cooldown in the past so resend is allowed
    if (startResult.verificationSessionId) {
      updateSessionDelivery(
        startResult.verificationSessionId,
        Date.now() - 60_000,
        1,
        Date.now() - 1,
      );
    }

    const resendResult = await resendOutbound({ channel: "phone" });
    expect(resendResult.success).toBe(true);
    expect(resendResult.verificationSessionId).toBeDefined();
    expect(resendResult.sendCount).toBe(2);
  });

  test("Voice: preserves originConversationId on resend", async () => {
    const startResult = await startOutbound({
      channel: "phone",
      destination: "+15551113333",
    });
    expect(startResult.success).toBe(true);

    if (startResult.verificationSessionId) {
      updateSessionDelivery(
        startResult.verificationSessionId,
        Date.now() - 60_000,
        1,
        Date.now() - 1,
      );
    }

    const resendResult = await resendOutbound({
      channel: "phone",
      originConversationId: "conv-resend-voice-origin",
    });
    expect(resendResult.success).toBe(true);
    expect(resendResult.originConversationId).toBe("conv-resend-voice-origin");
  });

  test("voice: preserves originConversationId on resend and passes it to call initiation", async () => {
    const startResult = await startOutbound({
      channel: "phone",
      destination: "+15559991111",
    });
    expect(startResult.success).toBe(true);

    if (startResult.verificationSessionId) {
      updateSessionDelivery(
        startResult.verificationSessionId,
        Date.now() - 60_000,
        1,
        Date.now() - 1,
      );
    }

    const resendResult = await resendOutbound({
      channel: "phone",
      originConversationId: "conv-resend-voice-origin",
    });
    expect(resendResult.success).toBe(true);
    expect(resendResult.originConversationId).toBe("conv-resend-voice-origin");

    // Allow the fire-and-forget async call to flush
    await waitFor(() =>
      calls().some(
        (c) =>
          c.initiatedFromConversationId === "conv-resend-voice-origin" &&
          !!c.providerCallSid,
      ),
    );

    // The resend voice call should carry the origin conversation ID
    const resendCall = calls().find(
      (c) => c.initiatedFromConversationId === "conv-resend-voice-origin",
    );
    expect(resendCall).toBeDefined();
    expect(resendCall!.toNumber).toBe("+15559991111");
  });
});

// ===========================================================================
// Shared action module: cancelOutbound
// ===========================================================================

describe("cancelOutbound", () => {
  test("returns no_active_session when no session exists", async () => {
    const result = await cancelOutbound({ channel: "phone" });
    expect(result.success).toBe(false);
    expect(result.error).toBe("no_active_session");
  });

  test("succeeds when an active session exists", async () => {
    const startResult = await startOutbound({
      channel: "phone",
      destination: "+15553334444",
    });
    expect(startResult.success).toBe(true);

    const cancelResult = await cancelOutbound({ channel: "phone" });
    expect(cancelResult.success).toBe(true);
    expect(cancelResult.channel).toBe("phone");
  });
});

// ===========================================================================
// HTTP route handlers
// ===========================================================================

describe("HTTP route: handleCreateVerificationSession (guardian path)", () => {
  test("throws BadRequestError when channel is missing", async () => {
    await expect(
      handleCreateVerificationSession({
        body: { destination: "+15551234567" },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("creates inbound challenge when destination is absent", async () => {
    const result = jsonObjectSchema.parse(
      await handleCreateVerificationSession({
        body: { channel: "phone" },
      }),
    );
    expect(result.success).toBe(true);
    expect(result.channel).toBe("phone");
  });

  test("returns success for valid voice start", async () => {
    const result = jsonObjectSchema.parse(
      await handleCreateVerificationSession({
        body: { channel: "phone", destination: "+15559999999" },
      }),
    );
    expect(result.success).toBe(true);
    expect(result.verificationSessionId).toBeDefined();
  });
});

describe("HTTP route: handleResendVerificationSession (guardian path)", () => {
  test("throws BadRequestError when channel is missing", async () => {
    await expect(handleResendVerificationSession({ body: {} })).rejects.toThrow(
      BadRequestError,
    );
  });

  test("throws BadRequestError for no_active_session", async () => {
    await expect(
      handleResendVerificationSession({ body: { channel: "phone" } }),
    ).rejects.toThrow(BadRequestError);
  });

  test("passes originConversationId through on successful resend", async () => {
    // Start a session first
    const startResult = jsonObjectSchema.parse(
      await handleCreateVerificationSession({
        body: { channel: "phone", destination: "+15556667777" },
      }),
    );
    expect(startResult.success).toBe(true);

    // Expire the cooldown so resend is allowed
    if (startResult.verificationSessionId) {
      updateSessionDelivery(
        z.string().parse(startResult.verificationSessionId),
        Date.now() - 60_000,
        1,
        Date.now() - 1,
      );
    }

    const resendResult = jsonObjectSchema.parse(
      await handleResendVerificationSession({
        body: {
          channel: "phone",
          originConversationId: "conv-resend-http-origin",
        },
      }),
    );
    expect(resendResult.success).toBe(true);
    expect(resendResult.originConversationId).toBe("conv-resend-http-origin");
  });
});

describe("HTTP route: handleCancelVerificationSession (guardian path)", () => {
  test("throws BadRequestError when channel is missing", async () => {
    await expect(handleCancelVerificationSession({ body: {} })).rejects.toThrow(
      BadRequestError,
    );
  });

  test("returns success even when no active session exists", async () => {
    const result = await handleCancelVerificationSession({
      body: { channel: "phone" },
    });
    expect(result.success).toBe(true);
  });

  test("returns success when active session is cancelled", async () => {
    // Start a session
    const startResult = jsonObjectSchema.parse(
      await handleCreateVerificationSession({
        body: { channel: "phone", destination: "+15558887777" },
      }),
    );
    expect(startResult.success).toBe(true);

    // Cancel it
    const cancelResult = await handleCancelVerificationSession({
      body: { channel: "phone" },
    });
    expect(cancelResult.success).toBe(true);
  });
});

// ===========================================================================
// Origin conversation linkage
// ===========================================================================

describe("origin conversation linkage", () => {
  test("startOutbound voice echoes originConversationId in result (first number)", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15551119999",
      originConversationId: "conv-origin-voice-test-1",
    });
    expect(result.success).toBe(true);
    expect(result.originConversationId).toBe("conv-origin-voice-test-1");
  });

  test("startOutbound voice echoes originConversationId in result (second number)", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15552229999",
      originConversationId: "conv-origin-voice-test",
    });
    expect(result.success).toBe(true);
    expect(result.originConversationId).toBe("conv-origin-voice-test");
  });

  test("startOutbound Telegram (chat ID) echoes originConversationId in result", async () => {
    const result = await startOutbound({
      channel: "telegram",
      destination: "999888777",
      originConversationId: "conv-origin-tg-test",
    });
    expect(result.success).toBe(true);
    expect(result.originConversationId).toBe("conv-origin-tg-test");
  });

  test("startOutbound without originConversationId returns undefined for field", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15553338888",
    });
    expect(result.success).toBe(true);
    expect(result.originConversationId).toBeUndefined();
  });

  test("HTTP handleCreateVerificationSession passes originConversationId through", async () => {
    const result = jsonObjectSchema.parse(
      await handleCreateVerificationSession({
        body: {
          channel: "phone",
          destination: "+15557776666",
          originConversationId: "conv-origin-http-test",
        },
      }),
    );
    expect(result.success).toBe(true);
    expect(result.originConversationId).toBe("conv-origin-http-test");
  });

  test("voice call initiation receives originConversationId", async () => {
    const result = await startOutbound({
      channel: "phone",
      destination: "+15554443333",
      originConversationId: "conv-origin-voice-init",
    });
    expect(result.success).toBe(true);

    // Allow the fire-and-forget async call to flush
    await waitFor(() =>
      calls().some(
        (c) =>
          c.initiatedFromConversationId === "conv-origin-voice-init" &&
          !!c.providerCallSid,
      ),
    );

    // The voice call should have been called with originConversationId
    expect(calls().length).toBeGreaterThan(0);
    const lastCall = calls()[calls().length - 1];
    expect(lastCall.toNumber).toBe("+15554443333");
    expect(lastCall.initiatedFromConversationId).toBe("conv-origin-voice-init");
  });

  test("resendOutbound voice carries originConversationId to call initiation", async () => {
    // Start a voice session (no origin initially)
    const startResult = await startOutbound({
      channel: "phone",
      destination: "+15552228888",
    });
    expect(startResult.success).toBe(true);

    // Expire cooldown
    if (startResult.verificationSessionId) {
      updateSessionDelivery(
        startResult.verificationSessionId,
        Date.now() - 60_000,
        1,
        Date.now() - 1,
      );
    }

    // Resend with origin conversation ID
    const resendResult = await resendOutbound({
      channel: "phone",
      originConversationId: "conv-resend-origin-linkage",
    });
    expect(resendResult.success).toBe(true);
    expect(resendResult.originConversationId).toBe(
      "conv-resend-origin-linkage",
    );

    // Allow fire-and-forget async call to flush
    await waitFor(() =>
      calls().some(
        (c) =>
          c.initiatedFromConversationId === "conv-resend-origin-linkage" &&
          !!c.providerCallSid,
      ),
    );

    const resendCall = calls().find(
      (c) => c.initiatedFromConversationId === "conv-resend-origin-linkage",
    );
    expect(resendCall).toBeDefined();
    expect(resendCall!.toNumber).toBe("+15552228888");
  });
});

/**
 * A destination shaped the way each channel's own addresses are.
 *
 * Email is absent: its transport goes through the cloud client, which is a
 * heavier boundary than this file's concern. It reaches delivery through the
 * same shared path as the two spec-driven channels here, so that path is
 * covered.
 */
const DESTINATIONS: Array<{
  channel: Parameters<typeof startOutbound>[0]["channel"];
  destination: string;
}> = [
  { channel: "slack", destination: "U0123456789" },
  { channel: "discord", destination: "900000000000000042" },
  { channel: "telegram", destination: "123456789" },
];

describe("startOutbound delivers from inside the action", () => {
  const deliveries: Array<{ transport: string; to: string; text: string }> = [];
  let restore: () => void;
  beforeEach(() => {
    deliveries.length = 0;
    const slackSend = spyOn(slack, "sendSlackReply").mockImplementation(
      async (chatId, text) => {
        deliveries.push({ transport: "slack", to: chatId, text });
        return { ok: true };
      },
    );
    const telegramSend = spyOn(
      telegram,
      "sendTelegramReply",
    ).mockImplementation(async (chatId, text) => {
      deliveries.push({ transport: "telegram", to: chatId, text });
      return { messageIds: [] };
    });
    const openDm = spyOn(discordApi, "openDiscordDmChannel").mockImplementation(
      async (id) => "dm-for-" + id,
    );
    const discordSend = spyOn(discord, "sendDiscordReply").mockImplementation(
      async (target, text) => {
        deliveries.push({ transport: "discord", to: target.channelId, text });
        return { messageIds: [] };
      },
    );
    restore = () => {
      slackSend.mockRestore();
      telegramSend.mockRestore();
      openDm.mockRestore();
      discordSend.mockRestore();
    };
  });
  afterEach(() => restore());
  for (const { channel, destination } of DESTINATIONS) {
    test(`${channel} sends exactly one message`, async () => {
      const result = await startOutbound({
        channel,
        destination,
      });

      expect(result.success).toBe(true);
      const sent = deliveries.filter((d) => d.transport === channel);
      expect(sent).toHaveLength(1);
      expect(sent[0].text.length).toBeGreaterThan(0);
    });
  }

  test("resend delivers too, on every channel that starts", async () => {
    // Start and resend run the same mint-and-send, so this is coverage of that
    // shared path from its second entry point rather than of resend as a
    // feature.
    for (const { channel, destination } of DESTINATIONS) {
      resetVerificationSessionsSim();
      const start = await startOutbound({
        channel,
        destination,
      });
      expect(start.verificationSessionId).toBeDefined();

      // A start stamps a 15-second resend cooldown. That cooldown is its own
      // behaviour; clearing it here is what lets this reach the delivery.
      updateSessionDelivery(start.verificationSessionId!, Date.now(), 1, null);
      deliveries.length = 0;

      const result = await resendOutbound({ channel });
      expect(result.success).toBe(true);
      expect(deliveries.filter((d) => d.transport === channel)).toHaveLength(1);
    }
  });

  test("no channel returns a payload for the caller to send instead", async () => {
    // A `_pending*` field means some channel is minting a session whose
    // message it never sends, which no per-channel delivery assertion above
    // would catch on its own: that channel simply would not appear.
    for (const { channel, destination } of DESTINATIONS) {
      const result = await startOutbound({
        channel,
        destination,
      });
      for (const key of Object.keys(result)) {
        expect(key.startsWith("_pending")).toBe(false);
      }
    }
  });

  test("a Discord code is addressed to the opened DM, not the user id", async () => {
    // The user snowflake has to be resolved to a channel before the send, and
    // both are bare digits, so an unresolved delivery does not fail loudly.
    await startOutbound({
      channel: "discord",
      destination: "900000000000000042",
    });

    const sent = deliveries.filter((d) => d.transport === "discord");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("dm-for-900000000000000042");
  });
});
