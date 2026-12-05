/**
 * Tests for `extractUserPromptText` — the turn-anchor prompt primitive shared
 * by the send paths. DB-backed: exercises the real message CRUD against the
 * test database rather than mocking persistence.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { extractUserPromptText } from "./daemon/conversation-history.js";
import { getDb } from "./persistence/db-connection.js";
import { initializeDb } from "./persistence/db-init.js";
import { conversations, messages } from "./persistence/schema/conversations.js";

await initializeDb();

const CONV_ID = "conv-retry-discard-test";

function seedConversation(): void {
  const now = Date.now();
  getDb()
    .insert(conversations)
    .values({
      id: CONV_ID,
      title: "Retry discard test",
      createdAt: now,
      updatedAt: now,
      source: "test",
      conversationType: "standard",
    })
    .run();
}

function clearAll(): void {
  getDb().delete(messages).run();
  getDb().delete(conversations).run();
}

beforeEach(() => {
  clearAll();
  seedConversation();
});

describe("extractUserPromptText", () => {
  test("joins text blocks and skips system_notice and non-text blocks", () => {
    expect(
      extractUserPromptText([
        { type: "text", text: "line one" },
        {
          type: "text",
          text: "<system_notice>internal nudge</system_notice>",
        },
        { type: "tool_result", tool_use_id: "t1", content: "ignored" },
        { type: "text", text: "line two" },
      ]),
    ).toBe("line one\nline two");
  });

  test("empty content → empty string", () => {
    expect(extractUserPromptText([])).toBe("");
  });
});
