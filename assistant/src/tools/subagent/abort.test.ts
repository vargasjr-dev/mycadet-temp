import { describe, expect, test } from "bun:test";

import {
  findTool,
  injectSubagent,
  makeContext,
} from "../../__tests__/helpers/subagent-tools.js";
import { getSubagentManager } from "../../subagent/manager.js";
import { executeSubagentAbort } from "./abort.js";

test("abort tool has correct definition", () => {
  const def = findTool("subagent_abort");
  expect(def).toBeDefined();
  expect(def.input_schema.required).toEqual([]);
  expect(def.input_schema.properties.label).toBeDefined();
});

test("abort returns error for unknown subagent_id", async () => {
  const result = await executeSubagentAbort(
    { subagent_id: "nonexistent-id" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("Could not abort");
});

test("abort returns error when missing subagent_id", async () => {
  const result = await executeSubagentAbort({}, makeContext("sess-1"));
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

describe("Subagent tool ownership validation", () => {
  const ownerConversation = "owner-sess";
  const otherConversation = "other-sess";
  const subagentId = "owned-sub-1";

  const manager = getSubagentManager();
  injectSubagent(manager, subagentId, ownerConversation);

  test("abort rejects non-owner conversation", async () => {
    const result = await executeSubagentAbort(
      { subagent_id: subagentId },
      makeContext(otherConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Could not abort");
  });

  test("abort succeeds for owner conversation", async () => {
    const result = await executeSubagentAbort(
      { subagent_id: subagentId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
  });
});

// ── Abort success path details ──────────────────────────────────────

describe("Subagent abort success responses", () => {
  test("abort returns subagentId and aborted status on success", async () => {
    const manager = getSubagentManager();
    const subagentId = "abort-detail-1";
    injectSubagent(manager, subagentId, "abort-owner-sess", "running");

    const result = await executeSubagentAbort(
      { subagent_id: subagentId },
      makeContext("abort-owner-sess"),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe(subagentId);
    expect(parsed.status).toBe("aborted");
    expect(parsed.message).toContain("aborted successfully");
  });

  test("abort fails for already-completed subagent", async () => {
    const manager = getSubagentManager();
    const subagentId = "abort-completed-1";
    injectSubagent(manager, subagentId, "abort-owner-sess", "completed");

    const result = await executeSubagentAbort(
      { subagent_id: subagentId },
      makeContext("abort-owner-sess"),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Could not abort");
  });

  test("abort fails for already-failed subagent", async () => {
    const manager = getSubagentManager();
    const subagentId = "abort-failed-1";
    injectSubagent(manager, subagentId, "abort-owner-sess", "failed");

    const result = await executeSubagentAbort(
      { subagent_id: subagentId },
      makeContext("abort-owner-sess"),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Could not abort");
  });
});
