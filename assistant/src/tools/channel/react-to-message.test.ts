import { beforeEach, describe, expect, test } from "bun:test";

import { seedHistory } from "../../__tests__/helpers/conversation-history.js";
import { useConversationRegistry } from "../../__tests__/helpers/conversation-registry.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import {
  type HttpRequestRecord,
  mockHttp,
} from "../../__tests__/requests-mock.js";
import { deleteConversation } from "../../daemon/conversation-registry.js";
import type { QueuedReactionRecord } from "../../daemon/reaction-record.js";
import { getMessages } from "../../persistence/conversation-crud.js";
import { credentialKey } from "../../security/credential-key.js";
import type { ToolContext } from "../types.js";

useWorkspaceDatabase();
useMemorySecureKeys({
  [credentialKey("slack_channel", "bot_token")]: "xoxb-test",
  [credentialKey("discord_channel", "bot_token")]: "discord-test",
});
const reactCalls: HttpRequestRecord[] = [];
let reactResultOk = true;

let queued: Array<{ conversationId: string; record: QueuedReactionRecord }> =
  [];

const registry = useConversationRegistry();

const { reactToMessageTool } = await import("./react-to-message.js");

function channelContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "conv-1",
    trustClass: "guardian",
    executionChannel: "slack",
    requesterChatId: "C123",
    sourceMessageId: "1700000000.111111",
    ...overrides,
  };
}

describe("react_to_message", () => {
  beforeEach(() => {
    reactCalls.length = 0;
    reactResultOk = true;
    queued = [];
    seedHistory("conv-1", []);
    const http = mockHttp();
    http.on(/reactions\.(add|remove)/, (req) => {
      reactCalls.push(req);
      return reactResultOk
        ? { ok: true }
        : { ok: false, error: "invalid_name" };
    });
    http.on(/discord.com/, (req) => {
      reactCalls.push(req);
      return new Response(null, { status: 204 });
    });
    registry.register("conv-1", {
      queueReactionRecord: (record) => {
        queued.push({ conversationId: "conv-1", record });
      },
    });
  });

  test("reacts to the triggering message by default", async () => {
    const result = await reactToMessageTool.execute(
      { emoji: "thumbsup" },
      channelContext(),
    );
    expect(result.isError).toBe(false);
    expect(reactCalls).toHaveLength(1);
    expect(reactCalls[0].url).toContain("reactions.add");
    expect(reactCalls[0].body).toMatchObject({
      channel: "C123",
      timestamp: "1700000000.111111",
      name: "thumbsup",
    });
  });

  test("an explicit messageId overrides the default target", async () => {
    await reactToMessageTool.execute(
      { emoji: "tada", messageId: "1700000000.222222" },
      channelContext(),
    );
    expect(reactCalls[0]?.body).toMatchObject({
      timestamp: "1700000000.222222",
    });
  });

  test("the turn's thread coordinate rides only the default target", async () => {
    await reactToMessageTool.execute(
      { emoji: "👍" },
      channelContext({
        executionChannel: "discord",
        requesterChatId: "1234",
        sourceThreadId: "5678",
        sourceMessageId: "12345",
      }),
    );
    expect(reactCalls[0]?.url).toContain("/channels/5678/messages/12345/");

    await reactToMessageTool.execute(
      { emoji: "👍", messageId: "12346" },
      channelContext({
        executionChannel: "discord",
        requesterChatId: "1234",
        sourceThreadId: "5678",
        sourceMessageId: "12345",
      }),
    );
    expect(reactCalls[1]?.url).toContain("/channels/1234/messages/12346/");
  });

  test("remove action passes through and reports removal", async () => {
    const result = await reactToMessageTool.execute(
      { emoji: "tada", action: "remove" },
      channelContext(),
    );
    expect(reactCalls[0]?.url).toContain("reactions.remove");
    expect(result.content).toContain("Removed");
  });

  test("errors without channel message context", async () => {
    const result = await reactToMessageTool.execute(
      { emoji: "thumbsup" },
      channelContext({ executionChannel: undefined }),
    );
    expect(result.isError).toBe(true);
    expect(reactCalls).toHaveLength(0);
  });

  test("errors on a channel without the capability", async () => {
    const result = await reactToMessageTool.execute(
      { emoji: "thumbsup" },
      channelContext({ executionChannel: "email" }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("does not support reactions");
    expect(reactCalls).toHaveLength(0);
  });

  test("a channel rejection reaches the model as an error", async () => {
    reactResultOk = false;
    const result = await reactToMessageTool.execute(
      { emoji: "thumbsup" },
      channelContext(),
    );
    expect(result.isError).toBe(true);
  });

  test("a delivered reaction queues its durable record on the conversation", async () => {
    await reactToMessageTool.execute({ emoji: "thumbsup" }, channelContext());
    expect(queued).toHaveLength(1);
    expect(queued[0]).toEqual({
      conversationId: "conv-1",
      record: {
        channel: "slack",
        chatId: "C123",
        messageId: "1700000000.111111",
        emoji: "thumbsup",
        emojiKind: "unicode",
        emojiName: "👍️",
        op: "added",
        provenanceTrustClass: "guardian",
      },
    });
    expect(getMessages("conv-1")).toHaveLength(0);
  });

  test("a removed reaction queues op removed", async () => {
    await reactToMessageTool.execute(
      { emoji: "thumbsup", action: "remove" },
      channelContext(),
    );
    expect(queued[0]?.record.op).toBe("removed");
  });

  test("with no resident conversation the record persists directly", async () => {
    deleteConversation("conv-1");
    await reactToMessageTool.execute({ emoji: "thumbsup" }, channelContext());
    expect(queued).toHaveLength(0);
    expect(getMessages("conv-1")).toHaveLength(1);
    expect(getMessages("conv-1")[0].metadata).toContain("thumbsup");
  });

  test("a rejected reaction records nothing", async () => {
    reactResultOk = false;
    await reactToMessageTool.execute({ emoji: "thumbsup" }, channelContext());
    expect(queued).toHaveLength(0);
    expect(getMessages("conv-1")).toHaveLength(0);
  });

  test("rejects input with no emoji", async () => {
    const result = await reactToMessageTool.execute({}, channelContext());
    expect(result.isError).toBe(true);
    expect(reactCalls).toHaveLength(0);
  });
});
