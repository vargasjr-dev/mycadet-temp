import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { mockHttp } from "../../__tests__/requests-mock.js";

// ---------------------------------------------------------------------------
// Mocks — must be declared before importing the module under test
// ---------------------------------------------------------------------------

mock.module("../approval-message-composer.js", () => ({
  composeApprovalMessageGenerative: async () => "Already resolved.",
}));

// ---------------------------------------------------------------------------
// Import the module under test after mocks are set up
// ---------------------------------------------------------------------------

import pino from "pino";

import {
  clearStaleNotificationCache,
  deliverStaleApprovalReply,
} from "./guardian-approval-reply-helpers.js";

const noopLogger = pino({ level: "silent" });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("deliverStaleApprovalReply deduplication", () => {
  beforeEach(() => {
    mockHttp().on("POST", "https://example.com/reply", { ok: true });
    clearStaleNotificationCache();
  });

  afterEach(() => {
    clearStaleNotificationCache();
  });

  test("sends the first 'approval_already_resolved' notification", async () => {
    await deliverStaleApprovalReply({
      scenario: "approval_already_resolved",
      sourceChannel: "slack",
      replyCallbackUrl: "https://example.com/reply",
      chatId: "chat-1",
      assistantId: "asst-1",
      logger: noopLogger,
      errorLogMessage: "test",
    });

    expect(mockHttp().calls("POST")).toHaveLength(1);
  });

  test("suppresses duplicate 'approval_already_resolved' for the same chat", async () => {
    const params = {
      scenario: "approval_already_resolved" as const,
      sourceChannel: "slack" as const,
      replyCallbackUrl: "https://example.com/reply",
      chatId: "chat-1",
      assistantId: "asst-1",
      logger: noopLogger,
      errorLogMessage: "test",
    };

    await deliverStaleApprovalReply(params);
    await deliverStaleApprovalReply(params);
    await deliverStaleApprovalReply(params);

    expect(mockHttp().calls("POST")).toHaveLength(1);
  });

  test("allows 'approval_already_resolved' for different chats", async () => {
    const base = {
      scenario: "approval_already_resolved" as const,
      sourceChannel: "slack" as const,
      replyCallbackUrl: "https://example.com/reply",
      assistantId: "asst-1",
      logger: noopLogger,
      errorLogMessage: "test",
    };

    await deliverStaleApprovalReply({ ...base, chatId: "chat-1" });
    await deliverStaleApprovalReply({ ...base, chatId: "chat-2" });

    expect(mockHttp().calls("POST")).toHaveLength(2);
  });

  test("does not deduplicate non-'approval_already_resolved' scenarios", async () => {
    const params = {
      scenario: "reminder_prompt" as const,
      sourceChannel: "slack" as const,
      replyCallbackUrl: "https://example.com/reply",
      chatId: "chat-1",
      assistantId: "asst-1",
      logger: noopLogger,
      errorLogMessage: "test",
    };

    await deliverStaleApprovalReply(params);
    await deliverStaleApprovalReply(params);

    expect(mockHttp().calls("POST")).toHaveLength(2);
  });

  test("allows re-send after cache is cleared (simulates TTL expiry)", async () => {
    const params = {
      scenario: "approval_already_resolved" as const,
      sourceChannel: "slack" as const,
      replyCallbackUrl: "https://example.com/reply",
      chatId: "chat-1",
      assistantId: "asst-1",
      logger: noopLogger,
      errorLogMessage: "test",
    };

    await deliverStaleApprovalReply(params);
    expect(mockHttp().calls("POST")).toHaveLength(1);

    // Simulate TTL expiry
    clearStaleNotificationCache();

    await deliverStaleApprovalReply(params);
    expect(mockHttp().calls("POST")).toHaveLength(2);
  });

  test("does not cache dedup key when delivery fails, allowing retries", async () => {
    const params = {
      scenario: "approval_already_resolved" as const,
      sourceChannel: "slack" as const,
      replyCallbackUrl: "https://example.com/reply",
      chatId: "chat-1",
      assistantId: "asst-1",
      logger: noopLogger,
      errorLogMessage: "test",
    };

    // First attempt fails — should not cache the dedup key
    mockHttp().on("POST", params.replyCallbackUrl, [
      new Error("simulated delivery failure"),
    ]);
    await deliverStaleApprovalReply(params);
    expect(mockHttp().calls("POST")).toHaveLength(1);

    // Second attempt succeeds — should not be suppressed by dedup

    await deliverStaleApprovalReply(params);
    expect(mockHttp().calls("POST")).toHaveLength(2);
  });
});
