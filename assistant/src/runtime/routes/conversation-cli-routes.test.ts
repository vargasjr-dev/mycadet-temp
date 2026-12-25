import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useApprovalCardRequests } from "../../__tests__/helpers/approval-card-requests.js";
import { seedHistory } from "../../__tests__/helpers/conversation-history.js";
import { useGatewayRequests } from "../../__tests__/requests-mock.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import { upsertBinding } from "../../persistence/external-conversation-store.js";
await initializeDb();
const gateway = useGatewayRequests();
const calls = useApprovalCardRequests();
const replies = () => calls("/chat.postMessage").map((c) => c.body);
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
  mockHttp().on("slack.com/api/chat.postMessage", () =>
    Response.json({ ok: true, ts: "1700000000.000200" }),
  );

  gateway.on("detach_slack_active_thread", {
    detached: true,
    channelId: "C123",
    threadTs: "1700000000.000100",
  });
});
async function callSlackDetachRoute(body: Record<string, unknown>) {
  return slackDetachRoute.handler({ body });
}

function bind(
  overrides: { sourceChannel?: string; externalThreadId?: null } = {},
) {
  seedHistory("conv-1", []);
  upsertBinding({
    conversationId: "conv-1",
    sourceChannel: "slack",
    externalChatId: "C123",
    externalThreadId: "1700000000.000100",
    ...overrides,
  });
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

    expect(gateway.calls()).toEqual([
      {
        method: "detach_slack_active_thread",
        params: {
          channelId: "C123",
          threadTs: "1700000000.000100",
        },
        timeoutMs: 5000,
      },
    ]);
    expect(replies()).toMatchObject([
      {
        channel: "C123",
        text: "Muted this Slack thread. I won't respond to further replies here unless you mention me again.",
        thread_ts: "1700000000.000100",
      },
    ]);
  });

  test("resolves Slack identifiers from a conversation binding", async () => {
    bind();

    const result = await callSlackDetachRoute({ conversationId: "conv-1" });

    expect(result).toEqual({
      detached: true,
      channelId: "C123",
      threadTs: "1700000000.000100",
      source: "conversation_binding",
      conversationId: "conv-1",
    });

    expect(gateway.calls()[0]).toMatchObject({
      method: "detach_slack_active_thread",
      params: {
        channelId: "C123",
        threadTs: "1700000000.000100",
      },
    });
    expect(replies()).toMatchObject([
      {
        channel: "C123",
        text: "Muted this Slack thread. I won't respond to further replies here unless you mention me again.",
        thread_ts: "1700000000.000100",
      },
    ]);
  });

  test("does not send a confirmation when the gateway reports no detach", async () => {
    gateway.on("detach_slack_active_thread", {
      detached: false,
      channelId: "C123",
      threadTs: "1700000000.000100",
    });

    const result = await callSlackDetachRoute({
      channelId: "C123",
      threadTs: "1700000000.000100",
    });

    expect(result).toMatchObject({ detached: false });
    expect(replies()).toHaveLength(0);
  });

  test("returns NOT_FOUND when no conversation binding exists", async () => {
    await expectRouteError({ conversationId: "conv-missing" }, "NOT_FOUND");
    expect(gateway.calls()).toHaveLength(0);
  });

  test("rejects non-Slack conversation bindings", async () => {
    bind({ sourceChannel: "telegram" });

    await expectRouteError({ conversationId: "conv-1" }, "BAD_REQUEST");
    expect(gateway.calls()).toHaveLength(0);
  });

  test("rejects Slack bindings that are not thread-bound", async () => {
    bind({ externalThreadId: null });

    await expectRouteError({ conversationId: "conv-1" }, "BAD_REQUEST");
    expect(gateway.calls()).toHaveLength(0);
  });

  test("rejects malformed gateway responses", async () => {
    gateway.on("detach_slack_active_thread", { detached: true });

    await expectRouteError(
      { channelId: "C123", threadTs: "1700000000.000100" },
      "BAD_GATEWAY",
    );
    expect(replies()).toHaveLength(0);
  });

  test("reports a gateway error when the confirmation message cannot be sent", async () => {
    mockHttp().on("slack.com/api/chat.postMessage", () =>
      Response.json({ ok: false, error: "not_in_channel" }),
    );

    await expectRouteError(
      { channelId: "C123", threadTs: "1700000000.000100" },
      "BAD_GATEWAY",
    );
    expect(gateway.calls()).toHaveLength(1);
    expect(replies()).toHaveLength(1);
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
