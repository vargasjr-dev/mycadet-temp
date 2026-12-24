/**
 * DiscordAdapter delivery behavior.
 *
 * The invariant under test: the adapter addresses the *person*. Every send
 * and update resolves the DM channel from the guardian's user snowflake at
 * call time, so a room id stored anywhere can never become a delivery
 * target, and approval notifications carry the typed-command instructions
 * because nothing ingests component presses yet.
 */
import { beforeEach, describe, expect, test } from "bun:test";

const dmOpens: string[] = [];
const sendCalls: Array<{
  channelId: string;
  text: string;
  components?: unknown;
}> = [];
const editCalls: Array<{ channelId: string; messageId: string; text: string }> =
  [];

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { resetDiscordDmChannelCache } from "../messaging/providers/discord/api.js";
import { credentialKey } from "../security/credential-key.js";
useWorkspaceDatabase();
beforeEach(() => {
  resetDiscordDmChannelCache();
  useMemorySecureKeys({
    [credentialKey("discord_channel", "bot_token")]: "discord-test",
    [credentialKey("slack_channel", "bot_token")]: "xoxb-test",
  });
  const http = mockHttp();
  http.on("/users/@me/channels", ({ body }) => {
    const userId = String(jsonObjectSchema.parse(body).recipient_id);
    dmOpens.push(userId);
    return Response.json({ id: "dm-for-" + userId });
  });
  http.on(/discord.com.*\/messages/, ({ url, method, body }) => {
    const { content, components } = jsonObjectSchema.parse(body);

    const channel = url.split("/channels/")[1]!.split("/")[0]!;
    if (method === "PATCH") {
      editCalls.push({
        channelId: channel,
        messageId: new URL(url).pathname.split("/").at(-1)!,
        text: String(content),
      });
    } else {
      if (components && failRichSends) {
        return Response.json(
          { message: "component rejection" },
          { status: 400 },
        );
      }
      sendCalls.push({ channelId: channel, text: String(content), components });
    }
    return Response.json({ id: String(2000 + sendCalls.length) });
  });
  http.on("chat.postMessage", ({ body }) => {
    const data = jsonObjectSchema.parse(body);
    sendCallsNotificationSlackAdapter.push({
      chatId: String(data.channel),
      text: String(data.text),
      options: data,
    });
    return Response.json({
      ok: true,
      ts: String(1700000000 + sendCallsNotificationSlackAdapter.length),
      channel: data.channel,
    });
  });
});
import type { ChannelDeliveryPayload, ChannelDestination } from "./types.js";

const { DiscordAdapter } = await import("./adapters/discord.js");

const GUARDIAN_USER_ID = "111222333444555666";

function makePayload(
  overrides?: Partial<ChannelDeliveryPayload>,
): ChannelDeliveryPayload {
  return {
    sourceEventName: "schedule.notify",
    copy: {
      title: "Heads up",
      body: "Your task finished.",
    },
    urgency: "medium",
    ...overrides,
  };
}

function makeDestination(
  overrides?: Partial<ChannelDestination>,
): ChannelDestination {
  return {
    channel: "discord",
    endpoint: GUARDIAN_USER_ID,
    ...overrides,
  };
}

let failRichSends: boolean = false;

beforeEach(() => {
  dmOpens.length = 0;
  sendCalls.length = 0;
  editCalls.length = 0;
  failRichSends = false;
});

describe("DiscordAdapter.send", () => {
  test("resolves the DM channel from the guardian's user snowflake", async () => {
    const adapter = new DiscordAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(result.messageId).toBe("2001");
    expect(dmOpens).toEqual([GUARDIAN_USER_ID]);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].channelId).toBe(`dm-for-${GUARDIAN_USER_ID}`);
    expect(sendCalls[0].text).toContain("Your task finished.");
  });

  test("approval notifications deliver with component buttons", async () => {
    const adapter = new DiscordAdapter();
    const result = await adapter.send(
      makePayload({
        approvalContext: {
          requestId: "req-1",
          actions: [{ id: "approve_once", label: "Approve once" }],
          plainTextFallback: 'Reply "approve" or "reject" to decide.',
        },
      }),
      makeDestination(),
    );

    expect(result.success).toBe(true);
    expect(sendCalls).toHaveLength(1);
    expect(JSON.stringify(sendCalls[0].components)).toContain("req-1");
    // The rich card carries no typed-command tail; buttons are the controls.
    expect(sendCalls[0].text).not.toContain("Reply");
  });

  test("a mid-card failure completes the card instead of replaying it", async () => {
    failRichSends = true;
    const adapter = new DiscordAdapter();
    const result = await adapter.send(
      makePayload({
        copy: {
          title: "Heads up",
          body: "a".repeat(2100) + "tail of the card",
        },
        approvalContext: {
          requestId: "req-1",
          actions: [{ id: "approve_once", label: "Approve once" }],
          plainTextFallback: 'Reply "approve" or "reject" to decide.',
        },
      }),
      makeDestination(),
    );

    expect(result.success).toBe(true);
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[0].text).not.toContain("tail of the card");
    // Only the undelivered remainder goes out, with the typed instructions;
    // the delivered chunks are never sent twice.
    expect(sendCalls[1].components).toBeUndefined();
    expect(sendCalls[1].text).toContain("tail of the card");
    expect(sendCalls[1].text).toContain('Reply "approve" or "reject"');
  });

  test("a failed rich delivery falls back to the typed-command card", async () => {
    failRichSends = true;
    const adapter = new DiscordAdapter();
    const result = await adapter.send(
      makePayload({
        approvalContext: {
          requestId: "req-1",
          actions: [{ id: "approve_once", label: "Approve once" }],
          plainTextFallback: 'Reply "approve" or "reject" to decide.',
        },
      }),
      makeDestination(),
    );

    expect(result.success).toBe(true);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].components).toBeUndefined();
    expect(sendCalls[0].text).toContain(
      'Reply "approve" or "reject" to decide.',
    );
  });

  test("a question with no options is sent as text with its typed-reply instruction", async () => {
    const adapter = new DiscordAdapter();
    const result = await adapter.send(
      makePayload({
        approvalContext: {
          requestId: "req-voice-1",
          actions: [],
          plainTextFallback:
            'Reference code: DEF456. Reply "DEF456 <your answer>".',
          intent: "question",
        },
      }),
      makeDestination(),
    );

    expect(result.success).toBe(true);
    expect(sendCalls).toHaveLength(1);
    // No buttons to draw, so no components are attempted and the
    // instruction joins the text.
    expect(sendCalls[0].components).toBeUndefined();
    expect(sendCalls[0].text).toEndWith(
      'Reference code: DEF456. Reply "DEF456 <your answer>".',
    );
  });

  test("a destination without a guardian user id fails without calling the API", async () => {
    const adapter = new DiscordAdapter();
    const result = await adapter.send(
      makePayload(),
      makeDestination({ endpoint: undefined }),
    );

    expect(result.success).toBe(false);
    expect(dmOpens).toHaveLength(0);
    expect(sendCalls).toHaveLength(0);
  });
});

describe("DiscordAdapter.update", () => {
  test("edits the card through the same person-resolved DM channel", async () => {
    const adapter = new DiscordAdapter();
    const result = await adapter.update(
      {
        deliveryId: "delivery-1",
        destination: GUARDIAN_USER_ID,
        messageId: "2001",
      },
      { body: "This approval request has been resolved." },
    );

    expect(result.success).toBe(true);
    expect(result.messageId).toBe("2001");
    expect(dmOpens).toEqual([GUARDIAN_USER_ID]);
    expect(editCalls).toEqual([
      {
        channelId: `dm-for-${GUARDIAN_USER_ID}`,
        messageId: "2001",
        text: "This approval request has been resolved.",
      },
    ]);
  });

  test("a delivery row without a captured message id cannot be updated", async () => {
    const adapter = new DiscordAdapter();
    const result = await adapter.update(
      {
        deliveryId: "delivery-2",
        destination: GUARDIAN_USER_ID,
        messageId: null,
      },
      { body: "resolved" },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("missing_message_id");
    expect(editCalls).toHaveLength(0);
  });
});

/**
 * Tests for the Slack notification adapter's send path: which deliveries
 * render a card and which go out as text carrying the typed-reply
 * instruction.
 */

const sendCallsNotificationSlackAdapter: Array<{
  chatId: string;
  text: string;
  options: Record<string, unknown> | undefined;
}> = [];

const { SlackAdapter } = await import("./adapters/slack.js");

function makePayloadNotificationSlackAdapter(
  overrides?: Partial<ChannelDeliveryPayload>,
): ChannelDeliveryPayload {
  return {
    sourceEventName: "guardian.question",
    copy: {
      title: "Question",
      body: "What time works?",
      deliveryText: "What time works?",
    },
    urgency: "high",
    ...overrides,
  };
}

function makeDestinationNotificationSlackAdapter(): ChannelDestination {
  return { channel: "slack", endpoint: "D0GUARDIAN" };
}

describe("SlackAdapter.send", () => {
  beforeEach(() => {
    sendCallsNotificationSlackAdapter.length = 0;
  });

  test("a question with no options is sent as text with its typed-reply instruction", async () => {
    const adapter = new SlackAdapter();
    const result = await adapter.send(
      makePayloadNotificationSlackAdapter({
        contextPayload: {
          requestId: "req-voice-1",
          requestCode: "DEF456",
          requestKind: "pending_question",
          questionText: "What time works?",
        },
        approvalContext: {
          requestId: "req-voice-1",
          actions: [],
          plainTextFallback:
            'Reference code: DEF456. Reply "DEF456 <your answer>".',
          intent: "question",
        },
      }),
      makeDestinationNotificationSlackAdapter(),
    );

    expect(result.success).toBe(true);
    expect(sendCallsNotificationSlackAdapter).toHaveLength(1);
    // No buttons to draw, so no card: text, with the instruction appended.
    expect(sendCallsNotificationSlackAdapter[0]?.options?.blocks).toMatchObject(
      [{ type: "markdown" }],
    );
    expect(sendCallsNotificationSlackAdapter[0]?.text).toBe(
      'What time works?\n\nReference code: DEF456. Reply "DEF456 <your answer>".',
    );
  });

  test("a question with options renders a card whose text carries no instruction", async () => {
    const adapter = new SlackAdapter();
    await adapter.send(
      makePayloadNotificationSlackAdapter({
        copy: {
          title: "Question",
          body: "Which one?\n\n1. Left\n2. Right",
          deliveryText: "Which one?\n\n1. Left\n2. Right",
        },
        contextPayload: {
          requestId: "req-q-1",
          requestCode: "ABC123",
          requestKind: "pending_question",
          questionText: "Which one?",
          options: [
            { id: "left", label: "Left" },
            { id: "right", label: "Right" },
          ],
        },
        approvalContext: {
          requestId: "req-q-1",
          actions: [
            { id: "answer_0", label: "Left" },
            { id: "answer_1", label: "Right" },
            { id: "answer_skip", label: "Skip" },
          ],
          plainTextFallback:
            'Reference code: ABC123. Reply "ABC123 <your answer>".',
          intent: "question",
        },
      }),
      makeDestinationNotificationSlackAdapter(),
    );

    expect(sendCallsNotificationSlackAdapter).toHaveLength(1);
    expect(sendCallsNotificationSlackAdapter[0]?.options?.blocks).toBeDefined();
    expect(sendCallsNotificationSlackAdapter[0]?.text).not.toContain("ABC123");
    expect(
      JSON.stringify(sendCallsNotificationSlackAdapter[0]?.options?.blocks),
    ).toContain("req-q-1");
  });
});
