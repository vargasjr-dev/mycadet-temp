import { describe, expect, test } from "bun:test";

import {
  findTool,
  injectSubagent,
  makeContext,
} from "../../__tests__/helpers/subagent-tools.js";
import { getSubagentManager } from "../../subagent/manager.js";
import { executeSubagentMessage } from "./message.js";

test("message tool has correct definition", () => {
  const def = findTool("subagent_message");
  expect(def).toBeDefined();
  expect(def.input_schema.required).toEqual(["content"]);
  expect(def.input_schema.properties.label).toBeDefined();
});

test("message returns error for unknown subagent_id", async () => {
  const result = await executeSubagentMessage(
    { subagent_id: "nonexistent-id", content: "hello" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("Could not send");
});

test("message returns error when missing required fields", async () => {
  const result = await executeSubagentMessage(
    { subagent_id: "some-id" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

test("message returns error when missing subagent_id and label", async () => {
  const result = await executeSubagentMessage(
    { content: "hello" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

describe("Subagent tool ownership validation", () => {
  const ownerConversation = "owner-sess";
  const otherConversation = "other-sess";
  const subagentId = "owned-sub-1";

  const manager = getSubagentManager();
  injectSubagent(manager, subagentId, ownerConversation);

  test("message rejects non-owner conversation", async () => {
    const result = await executeSubagentMessage(
      { subagent_id: subagentId, content: "hello" },
      makeContext(otherConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Could not send");
  });
});

describe("Label-based subagent lookup", () => {
  const parentConversation = "label-test-sess";
  const subagentId = "label-sub-1";

  // Inject a subagent with a specific label for the test suite.
  const manager = getSubagentManager();
  injectSubagent(manager, subagentId, parentConversation, "running", {
    config: {
      id: subagentId,
      parentConversationId: parentConversation,
      label: "Research task",
      objective: "research something",
    },
  });

  test("subagent_message with label succeeds", async () => {
    const result = await executeSubagentMessage(
      { label: "Research task", content: "hello" },
      makeContext(parentConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe(subagentId);
    expect(parsed.message).toContain("Message sent");
  });
});

test("message rejects a non-string content", async () => {
  const result = await executeSubagentMessage(
    { subagent_id: "some-id", content: 42 },
    makeContext("sess-schema"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain('Invalid input for tool "subagent_message"');
  expect(result.content).toContain("content");
});

// ── Message success path ────────────────────────────────────────────

describe("Subagent message success path", () => {
  const ownerConversation = "msg-owner-sess";
  const subagentId = "msg-sub-1";

  test("message succeeds for owner conversation with running subagent", async () => {
    const manager = getSubagentManager();
    injectSubagent(manager, subagentId, ownerConversation, "running");

    const result = await executeSubagentMessage(
      { subagent_id: subagentId, content: "Continue working on this" },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe(subagentId);
    expect(parsed.message).toContain("Message sent");
  });

  test("message fails for terminal-state subagent", async () => {
    const manager = getSubagentManager();
    const completedId = "msg-sub-completed";
    injectSubagent(manager, completedId, ownerConversation, "completed");

    const result = await executeSubagentMessage(
      { subagent_id: completedId, content: "Are you there?" },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Could not send");
  });
});
