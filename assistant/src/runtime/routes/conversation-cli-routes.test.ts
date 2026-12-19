import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
type GatewayCall = {
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
};

type SlackReplyCall = {
  chatId: string;
  text: string;
  options?: Record<string, unknown>;
};

type MockBinding = {
  conversationId: string;
  sourceChannel: string;
  externalChatId: string;
  externalThreadId?: string | null;
  createdAt: number;
  updatedAt: number;
};

const gatewayCalls: GatewayCall[] = [];
const slackReplyCalls: SlackReplyCall[] = [];
const bindingCalls: string[] = [];

let gatewayResponse: unknown = {
  detached: true,
  channelId: "C123",
  threadTs: "1700000000.000100",
};
let slackReplyError: Error | null = null;
let mockBinding: MockBinding | null = null;

mock.module("../../ipc/gateway-client.js", () => ({
  ipcCall: async (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => {
    gatewayCalls.push({ method, params, timeoutMs });
    return gatewayResponse;
  },
  ipcCallPersistent: async (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => {
    gatewayCalls.push({ method, params, timeoutMs });
    return gatewayResponse;
  },
  resetPersistentClient: () => {},
  ipcGetFeatureFlags: async () => ({}),
  ipcGetTunnelStatus: async () => null,
  ipcClassifyRisk: async () => ({ risk: "low" }),
  ipcRegisterWebhookRoute: async () => ({
    ok: false as const,
    reason: "no_response" as const,
  }),
  ipcUnregisterWebhookRoute: async () => ({
    ok: false as const,
    reason: "no_response" as const,
  }),
  ipcListWebhookRoutes: async () => ({
    ok: false as const,
    reason: "no_response" as const,
  }),
}));

const actualSlackSend = await import("../../messaging/providers/slack/send.js");
mock.module("../../messaging/providers/slack/send.js", () => ({
  ...actualSlackSend,
  updateSlackMessage: async () => ({ ok: true, ts: "ts" }),
  sendSlackReply: async (
    chatId: string,
    text: string,
    options?: Record<string, unknown>,
  ) => {
    slackReplyCalls.push({ chatId, text, options });
    if (slackReplyError) {
      throw slackReplyError;
    }
    return { ok: true, ts: "1700000000.000200" };
  },
  sendSlackStreamOp: async () => ({ ok: true, ts: "1700000000.000200" }),
  sendSlackReaction: async () => {},
  sendSlackAgentSessionStatus: async () => {},
  sendSlackAttachments: async () => ({
    allFailed: false,
    failureCount: 0,
  }),
}));

mock.module("../../persistence/external-conversation-store.js", () => ({
  upsertBinding: () => {},
  upsertOutboundBinding: () => {},
  updateExternalChatName: () => {},
  getBindingByConversation: (conversationId: string) => {
    bindingCalls.push(conversationId);
    return mockBinding;
  },
  getBindingByChannelChat: () => null,
  getBindingByChannelChatThread: () => null,
  deleteBindingByChannelChat: () => {},
  deleteBindingByChannelChatThread: () => {},
  getBindingsForConversations: () => new Map(),
}));

const { ROUTES: CONVERSATION_CLI_ROUTES } =
  await import("./conversation-cli-routes.js");

const slackDetachRouteCandidate = CONVERSATION_CLI_ROUTES.find(
  (route) => route.operationId === "conversation_slack_detach_cli",
);

if (!slackDetachRouteCandidate) {
  throw new Error("conversation_slack_detach_cli route not registered");
}
const slackDetachRoute = slackDetachRouteCandidate;

beforeEach(() => {
  gatewayCalls.length = 0;
  slackReplyCalls.length = 0;
  bindingCalls.length = 0;

  gatewayResponse = {
    detached: true,
    channelId: "C123",
    threadTs: "1700000000.000100",
  };
  slackReplyError = null;
  mockBinding = null;
});
async function callSlackDetachRoute(body: Record<string, unknown>) {
  return slackDetachRoute.handler({ body });
}

function makeBinding(overrides: Partial<MockBinding> = {}): MockBinding {
  return {
    conversationId: "conv-1",
    sourceChannel: "slack",
    externalChatId: "C123",
    externalThreadId: "1700000000.000100",
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

async function expectRouteError(
  body: Record<string, unknown>,
  code: string,
): Promise<void> {
  try {
    await callSlackDetachRoute(body);
  } catch (err) {
    expect(err).toHaveProperty("code", code);
    return;
  }
  throw new Error(`Expected route error ${code}`);
}

describe("conversation_slack_detach_cli route", () => {
  test("detaches by explicit Slack identifiers without loading a binding", async () => {
    const result = await callSlackDetachRoute({
      channelId: "C123",
      threadTs: "1700000000.000100",
    });

    expect(result).toEqual({
      detached: true,
      channelId: "C123",
      threadTs: "1700000000.000100",
      source: "explicit",
    });
    expect(bindingCalls).toHaveLength(0);
    expect(gatewayCalls).toEqual([
      {
        method: "detach_slack_active_thread",
        params: {
          channelId: "C123",
          threadTs: "1700000000.000100",
        },
        timeoutMs: 5000,
      },
    ]);
    expect(slackReplyCalls).toEqual([
      {
        chatId: "C123",
        text: "Muted this Slack thread. I won't respond to further replies here unless you mention me again.",
        options: { threadTs: "1700000000.000100" },
      },
    ]);
  });

  test("resolves Slack identifiers from a conversation binding", async () => {
    mockBinding = makeBinding();

    const result = await callSlackDetachRoute({ conversationId: "conv-1" });

    expect(result).toEqual({
      detached: true,
      channelId: "C123",
      threadTs: "1700000000.000100",
      source: "conversation_binding",
      conversationId: "conv-1",
    });
    expect(bindingCalls).toEqual(["conv-1"]);
    expect(gatewayCalls[0]).toMatchObject({
      method: "detach_slack_active_thread",
      params: {
        channelId: "C123",
        threadTs: "1700000000.000100",
      },
    });
    expect(slackReplyCalls).toEqual([
      {
        chatId: "C123",
        text: "Muted this Slack thread. I won't respond to further replies here unless you mention me again.",
        options: { threadTs: "1700000000.000100" },
      },
    ]);
  });

  test("does not send a confirmation when the gateway reports no detach", async () => {
    gatewayResponse = {
      detached: false,
      channelId: "C123",
      threadTs: "1700000000.000100",
    };

    const result = await callSlackDetachRoute({
      channelId: "C123",
      threadTs: "1700000000.000100",
    });

    expect(result).toMatchObject({ detached: false });
    expect(slackReplyCalls).toHaveLength(0);
  });

  test("returns NOT_FOUND when no conversation binding exists", async () => {
    await expectRouteError({ conversationId: "conv-missing" }, "NOT_FOUND");
    expect(gatewayCalls).toHaveLength(0);
  });

  test("rejects non-Slack conversation bindings", async () => {
    mockBinding = makeBinding({ sourceChannel: "telegram" });

    await expectRouteError({ conversationId: "conv-1" }, "BAD_REQUEST");
    expect(gatewayCalls).toHaveLength(0);
  });

  test("rejects Slack bindings that are not thread-bound", async () => {
    mockBinding = makeBinding({ externalThreadId: null });

    await expectRouteError({ conversationId: "conv-1" }, "BAD_REQUEST");
    expect(gatewayCalls).toHaveLength(0);
  });

  test("rejects malformed gateway responses", async () => {
    gatewayResponse = { detached: true };

    await expectRouteError(
      { channelId: "C123", threadTs: "1700000000.000100" },
      "BAD_GATEWAY",
    );
    expect(slackReplyCalls).toHaveLength(0);
  });

  test("reports a gateway error when the confirmation message cannot be sent", async () => {
    slackReplyError = new Error("Slack bot token not configured");

    await expectRouteError(
      { channelId: "C123", threadTs: "1700000000.000100" },
      "BAD_GATEWAY",
    );
    expect(gatewayCalls).toHaveLength(1);
    expect(slackReplyCalls).toHaveLength(1);
  });
});

function exportHandler() {
  const route = CONVERSATION_CLI_ROUTES.find(
    (r) => r.endpoint === "conversations/cli/export",
  );
  if (!route) {
    throw new Error("export route not registered");
  }
  return route.handler;
}

describe("conversation export", () => {
  let conversationId: string;
  beforeAll(async () => {
    await initializeDb();
    const conversation = await createConversation("Export me");
    conversationId = conversation.id;
    await addMessage(
      conversationId,
      "user",
      JSON.stringify([{ type: "text", text: "what is on my calendar?" }]),
    );
    await addMessage(
      conversationId,
      "assistant",
      JSON.stringify([
        { type: "text", text: "You have two meetings today." },
        {
          type: "tool_use",
          id: "tu_1",
          name: "bash",
          input: { command: "cal" },
        },
      ]),
    );
    await addMessage(
      conversationId,
      "assistant",
      JSON.stringify([{ type: "text", text: "an ordinary reply" }]),
    );
  }, 30000);
  test("markdown export carries each row's rendered blocks", async () => {
    const result = z.looseObject({ output: z.string() }).parse(
      await exportHandler()({
        body: { conversationId: conversationId, format: "md" },
      }),
    );

    expect(result.output).toContain("# Export me");
    expect(result.output).toContain("what is on my calendar?");
    expect(result.output).toContain("You have two meetings today.");
    expect(result.output).toContain("[Tool: bash]");
    expect(result.output).toContain("an ordinary reply");
  });

  test("json export carries the same rows", async () => {
    const result = z.looseObject({ output: z.string() }).parse(
      await exportHandler()({
        body: { conversationId: conversationId, format: "json" },
      }),
    );

    expect(result.output).toContain("You have two meetings today.");
    expect(result.output).toContain("what is on my calendar?");
    expect(result.output).toContain("an ordinary reply");
  });
});
