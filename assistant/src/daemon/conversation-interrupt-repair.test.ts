import { beforeAll, describe, expect, test } from "bun:test";

import { z } from "zod";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import {
  ensureConversationExists,
  getMessages,
} from "../persistence/conversation-crud.js";
import { initializeDb } from "../persistence/db-init.js";
import type { Message } from "../providers/types.js";
import { PREEMPTED_TOOL_RESULT_TEXT } from "../util/abort-reasons.js";
import type { Conversation } from "./conversation.js";
import { repairInterruptedToolUseBlocks } from "./conversation-interrupt-repair.js";

beforeAll(async () => {
  await initializeDb();
});

async function repairSteeredTurn(messages: Message[]) {
  const originalLength = messages.length;
  const conversationId = crypto.randomUUID();
  ensureConversationExists(conversationId, "cadet");
  const conversation: Conversation = asConversation({
    conversationId,
    messages,
    pendingSteerRepair: true,
  });
  await repairInterruptedToolUseBlocks(conversation, { requireDurable: true });
  expect(conversation.pendingSteerRepair).toBe(false);
  expect(getMessages(conversationId).map((row) => row.content)).toEqual(
    messages.slice(originalLength).map((message) => message.content),
  );
}

describe("steer tool-result repair", () => {
  test("no-op when messages are empty", async () => {
    const messages: Message[] = [];
    await repairSteeredTurn(messages);
    expect(messages).toHaveLength(0);
  });

  test("no-op when last message is a user message", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ];
    await repairSteeredTurn(messages);
    expect(messages).toHaveLength(1);
  });

  test("no-op when last assistant message has no tool_use blocks", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "hi there" }],
      },
    ];
    await repairSteeredTurn(messages);
    expect(messages).toHaveLength(2);
  });

  test("no-op when tool_use has a matching tool_result", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "let me run a command" },
          {
            type: "tool_use",
            id: "tu_1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "file1.txt\nfile2.txt",
          },
        ],
      },
    ];
    await repairSteeredTurn(messages);
    // No synthetic message added
    expect(messages).toHaveLength(3);
  });

  test("injects synthetic tool_result for a single pending tool_use", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "let me run a command" },
          {
            type: "tool_use",
            id: "tu_1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
    ];
    await repairSteeredTurn(messages);
    expect(messages).toHaveLength(3);

    const synthetic = messages[2];
    expect(synthetic.role).toBe("user");
    expect(synthetic.content).toHaveLength(1);
    expect(synthetic.content[0].type).toBe("tool_result");
    if (synthetic.content[0].type === "tool_result") {
      expect(synthetic.content[0].tool_use_id).toBe("tu_1");
      expect(synthetic.content[0].is_error).toBe(false);
      expect(synthetic.content[0].content).toBe(PREEMPTED_TOOL_RESULT_TEXT);
    }
  });

  test("injects synthetic tool_results for multiple pending tool_use blocks", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_1",
            name: "bash",
            input: { command: "ls" },
          },
          {
            type: "tool_use",
            id: "tu_2",
            name: "read_file",
            input: { path: "/tmp/foo" },
          },
        ],
      },
    ];
    await repairSteeredTurn(messages);
    expect(messages).toHaveLength(3);

    const synthetic = messages[2];
    expect(synthetic.role).toBe("user");
    expect(synthetic.content).toHaveLength(2);

    const ids = synthetic.content
      .filter((b) => b.type === "tool_result")
      .map(
        (b) => z.looseObject({ tool_use_id: z.string() }).parse(b).tool_use_id,
      );
    expect(ids).toContain("tu_1");
    expect(ids).toContain("tu_2");
  });

  test("handles partial resolution — one of two tool_use blocks resolved", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_1",
            name: "bash",
            input: { command: "ls" },
          },
          {
            type: "tool_use",
            id: "tu_2",
            name: "read_file",
            input: { path: "/tmp/foo" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "file1.txt",
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "now reading the file" },
          {
            type: "tool_use",
            id: "tu_3",
            name: "write_file",
            input: { path: "/tmp/bar", content: "test" },
          },
        ],
      },
    ];
    await repairSteeredTurn(messages);
    expect(messages).toHaveLength(5);

    const synthetic = messages[4];
    expect(synthetic.role).toBe("user");
    expect(synthetic.content).toHaveLength(1);
    if (synthetic.content[0].type === "tool_result") {
      expect(synthetic.content[0].tool_use_id).toBe("tu_3");
      expect(synthetic.content[0].is_error).toBe(false);
    }
  });
});
