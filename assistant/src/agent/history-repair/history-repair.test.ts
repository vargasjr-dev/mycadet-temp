import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { mock } from "bun:test";
import { beforeEach } from "bun:test";

import { z } from "zod";

import {
  THRESHOLD_CHARS,
  TRUNCATION_MARKER,
} from "../../context/post-turn-tool-result-truncation.js";
import { Conversation } from "../../daemon/conversation.js";
import { resolveMessageContentBlocks } from "../../persistence/message-content-file.js";
import {
  ContextWindowManager,
  createContextSummaryMessage,
} from "../../plugins/defaults/compaction/window-manager.js";
import type { Message } from "../../providers/types.js";
import type { Provider } from "../../providers/types.js";
import {
  deepRepairHistory,
  isRepairableOrderingError,
  isUserTerminalHistoryError,
  repairHistory,
} from "./history-repair.js";

describe("repairHistory", () => {
  test("no-op for valid histories", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "read", input: { path: "/a" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "file contents",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Here is the file." }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toEqual(messages);
    expect(stats.assistantToolResultsMigrated).toBe(0);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
  });

  test("strips tool_result blocks from assistant messages", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Sure" },
          { type: "tool_result", tool_use_id: "tu_x", content: "stale" },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toHaveLength(2);
    expect(repaired[1].content).toEqual([{ type: "text", text: "Sure" }]);
    expect(stats.assistantToolResultsMigrated).toBe(1);
  });

  test("inserts missing tool_result when user message lacks it", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Run tool" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
          { type: "tool_use", id: "tu_2", name: "read", input: { path: "/b" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
          // tu_2 is missing
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(1);

    // The user message should now have both tool_results
    const userMsg = repaired[2];
    expect(userMsg.role).toBe("user");
    const trBlocks = userMsg.content.filter((b) => b.type === "tool_result");
    expect(trBlocks).toHaveLength(2);

    const synth = trBlocks.find(
      (b) => b.type === "tool_result" && b.tool_use_id === "tu_2",
    );
    expect(synth).toBeDefined();
    expect(synth!.type === "tool_result" && synth!.is_error).toBe(true);
  });

  test("injects synthetic user message when assistant tool_use has no following user message", () => {
    // assistant with tool_use followed by another assistant (no user in between)
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Oops" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(1);
    expect(repaired).toHaveLength(4);
    expect(repaired[2].role).toBe("user");
    expect(repaired[2].content[0].type).toBe("tool_result");
  });

  test("injects synthetic user message for trailing assistant with tool_use", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(1);
    expect(repaired).toHaveLength(3);
    expect(repaired[2].role).toBe("user");
  });

  test("downgrades orphan tool_result blocks to text", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
          {
            type: "tool_result",
            tool_use_id: "tu_unknown",
            content: "stale result",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.orphanToolResultsDowngraded).toBe(1);

    const userContent = repaired[2].content;
    expect(userContent).toHaveLength(2);
    expect(userContent[0].type).toBe("tool_result");
    expect(userContent[1].type).toBe("text");
    expect(userContent[1].type === "text" && userContent[1].text).toContain(
      "orphaned tool_result",
    );
  });

  test("downgrades tool_result in user message when no preceding tool_use", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "hi" },
          { type: "tool_result", tool_use_id: "tu_gone", content: "wat" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Hello" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.orphanToolResultsDowngraded).toBe(1);
    expect(repaired[0].content[1].type).toBe("text");
  });

  test("preserves non-tool content unchanged", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Hello" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "abc" },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm", signature: "sig" },
          { type: "text", text: "World" },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toEqual(messages);
    expect(stats.assistantToolResultsMigrated).toBe(0);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
  });

  test("idempotency: running twice produces same output", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
          { type: "tool_result", tool_use_id: "tu_x", content: "bad" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_orphan", content: "stale" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const first = repairHistory(messages);
    const second = repairHistory(first.messages);

    expect(second.messages).toEqual(first.messages);
    expect(second.stats.assistantToolResultsMigrated).toBe(0);
    expect(second.stats.missingToolResultsInserted).toBe(0);
    expect(second.stats.orphanToolResultsDowngraded).toBe(0);
  });

  test("handles multiple tool_use blocks with all results missing", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Run" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "bash", input: {} },
          { type: "tool_use", id: "tu_b", name: "read", input: {} },
          { type: "tool_use", id: "tu_c", name: "write", input: {} },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "next message" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    // The text-only user message should have 3 synthetic tool_results injected
    expect(stats.missingToolResultsInserted).toBe(3);

    const userMsg = repaired[2];
    const trBlocks = userMsg.content.filter((b) => b.type === "tool_result");
    expect(trBlocks).toHaveLength(3);
    // Original text content preserved
    expect(userMsg.content[0]).toEqual({ type: "text", text: "next message" });
  });

  test("migrates tool_result from assistant message to user message preserving content", () => {
    // Legacy corruption: assistant has both tool_use and its own tool_result
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
          { type: "tool_result", tool_use_id: "tu_1", content: "file1\nfile2" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Here are the files." }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.assistantToolResultsMigrated).toBe(1);
    expect(stats.missingToolResultsInserted).toBe(0);

    // assistant message should have tool_use only
    expect(repaired[1].content).toEqual([
      { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
    ]);

    // injected user message should carry the original result, not a synthetic error
    expect(repaired[2].role).toBe("user");
    expect(repaired[2].content).toEqual([
      { type: "tool_result", tool_use_id: "tu_1", content: "file1\nfile2" },
    ]);

    // original second assistant message follows
    expect(repaired[3].content).toEqual([
      { type: "text", text: "Here are the files." },
    ]);
  });

  test("migrates tool_result from assistant to following user message filling gap", () => {
    // assistant has tool_use(tu_1) + tool_result(tu_1), user message has no tool_result
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
          { type: "tool_result", tool_use_id: "tu_1", content: "success data" },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "thanks" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.assistantToolResultsMigrated).toBe(1);
    expect(stats.missingToolResultsInserted).toBe(0);

    // user message should now have both original text and the migrated tool_result
    const userMsg = repaired[2];
    expect(userMsg.content).toHaveLength(2);
    expect(userMsg.content[0]).toEqual({ type: "text", text: "thanks" });
    expect(userMsg.content[1]).toEqual({
      type: "tool_result",
      tool_use_id: "tu_1",
      content: "success data",
    });
  });

  test("merges user(tool_result) with user(text) in checkpoint handoff scenario", () => {
    // After a checkpoint handoff the history can end with:
    //   assistant(tool_use) -> user(tool_result) -> user(new_message)
    // repairHistory MUST merge these to satisfy the Anthropic API alternation
    // requirement. Undo semantics for the merged message are handled by
    // isUndoableUserMessage which considers a message with both tool_result
    // and text blocks as undoable (since it contains user-authored content).
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "file1" },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Now do something else" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.consecutiveSameRoleMerged).toBe(1);
    expect(repaired).toHaveLength(3);
    // user messages are merged into one
    expect(repaired[2].role).toBe("user");
    expect(repaired[2].content).toHaveLength(2);
    expect(repaired[2].content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "tu_1",
      content: "file1",
    });
    expect(repaired[2].content[1]).toEqual({
      type: "text",
      text: "Now do something else",
    });
  });

  test("merges multiple consecutive same-role messages", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "A" }] },
      { role: "user", content: [{ type: "text", text: "B" }] },
      { role: "user", content: [{ type: "text", text: "C" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.consecutiveSameRoleMerged).toBe(2);
    expect(repaired).toHaveLength(2);
    expect(repaired[0].role).toBe("user");
    expect(repaired[0].content).toHaveLength(3);
  });

  test("handles empty message array", () => {
    const { messages, stats } = repairHistory([]);
    expect(messages).toEqual([]);
    expect(stats.assistantToolResultsMigrated).toBe(0);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
    expect(stats.consecutiveSameRoleMerged).toBe(0);
  });

  test("keeps server_tool_use + web_search_tool_result paired in assistant message", () => {
    // Both blocks should stay in the assistant message (self-paired)
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Search for cats" }] },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "cats" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_1",
            content: [{ type: "web_search_result", url: "https://cats.com" }],
          },
          { type: "text", text: "Here are some results about cats." },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toEqual(messages);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
  });

  test("synthesizes web_search_tool_result in assistant message when missing (interrupted stream)", () => {
    // If server_tool_use has no paired result (e.g. stream was interrupted),
    // the synthetic result goes in the SAME assistant message, not a user message
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Search" }] },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "next message" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(1);

    // Synthetic result is in the assistant message, not the user message
    const assistantMsg = repaired[1];
    expect(assistantMsg.content).toHaveLength(2);
    expect(assistantMsg.content[1]).toMatchObject({
      type: "web_search_tool_result",
      tool_use_id: "stu_1",
      content: {
        type: "web_search_tool_result_error",
        error_code: "unavailable",
      },
    });

    // User message has no web_search_tool_result
    const userMsg = repaired[2];
    expect(
      userMsg.content.every((b) => b.type !== "web_search_tool_result"),
    ).toBe(true);
  });

  test("migrates legacy web_search_tool_result from user message to assistant message", () => {
    // Old history format: server_tool_use in assistant, web_search_tool_result in user.
    // Repair: synthesize result in assistant, orphan-downgrade the user-side result.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Search" }] },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_abc",
            name: "web_search",
            input: { query: "test" },
          },
          {
            type: "tool_use",
            id: "tu_1",
            name: "bash",
            input: { cmd: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_abc",
            content: [
              { type: "web_search_result", url: "https://example.com" },
            ],
          },
          { type: "tool_result", tool_use_id: "tu_1", content: "files" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    // Synthetic web_search_tool_result added to assistant message
    expect(stats.missingToolResultsInserted).toBe(1);

    // The assistant message now has the server pair + client tool_use
    const assistantMsg = repaired[1];
    const serverToolUse = assistantMsg.content.find(
      (b) => b.type === "server_tool_use",
    );
    const webSearchResult = assistantMsg.content.find(
      (b) => b.type === "web_search_tool_result",
    );
    expect(serverToolUse).toBeDefined();
    expect(webSearchResult).toBeDefined();

    // The user message has tool_result for tu_1, and the old web_search_tool_result is downgraded
    const userMsg = repaired[2];
    expect(stats.orphanToolResultsDowngraded).toBe(1);
    expect(userMsg.content.some((b) => b.type === "tool_result")).toBe(true);
    expect(
      userMsg.content.every((b) => b.type !== "web_search_tool_result"),
    ).toBe(true);
  });

  test("trailing server_tool_use is preserved as a deferred execution", () => {
    // An unanswered server_tool_use at the tail is a deferred search the
    // provider executes on the next request; repairing it would cancel the
    // search.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(0);
    expect(repaired).toHaveLength(2);
    expect(repaired[1].role).toBe("assistant");
    expect(repaired[1].content).toHaveLength(1);
    expect(repaired[1].content[0]).toMatchObject({
      type: "server_tool_use",
      id: "stu_1",
    });
  });

  test("deferred mixed tail (tool_use + server_tool_use, then tool_result) survives a reload untouched", () => {
    // Persisted mid-deferral shape: the model called a client tool and a
    // search in one parallel group, the client result came back, and the
    // daemon reloaded before the next model call ran the search.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Check both" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "stu_deferred",
            name: "web_search",
            input: { query: "news" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_a", content: "file" },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
    expect(repaired).toHaveLength(3);
    expect(repaired[1].content.map((b) => b.type)).toEqual([
      "tool_use",
      "server_tool_use",
    ]);
  });

  test("deferred mixed tail answered by a tool_result plus trailing text gets a synthetic result", () => {
    // Text after the client result closes the assistant turn on the provider
    // side, which then rejects the unanswered search as unpaired. The search
    // is an orphan here, so the synthetic error result keeps the request
    // valid at the cost of that one search. `deepRepairHistory` is the loop's
    // recovery path for that rejection.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Check both" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "web_fetch", input: {} },
          {
            type: "server_tool_use",
            id: "stu_deferred",
            name: "web_search",
            input: { query: "news" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_a",
            content: "Error: HTTP 404",
            is_error: true,
          },
          { type: "text", text: "<system_notice>retry</system_notice>" },
        ],
      },
    ];

    const { messages: repaired, stats } = deepRepairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(1);
    expect(repaired).toHaveLength(3);
    expect(repaired[1].content.map((b) => b.type)).toEqual([
      "tool_use",
      "server_tool_use",
      "web_search_tool_result",
    ]);
    expect(repaired[1].content[2]).toMatchObject({
      type: "web_search_tool_result",
      tool_use_id: "stu_deferred",
    });
    expect(repaired[2].content.map((b) => b.type)).toEqual([
      "tool_result",
      "text",
    ]);
  });

  test("cross-message server tool pair from a completed deferred execution survives a reload untouched", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Check both" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "stu_split",
            name: "web_search",
            input: { query: "news" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_a", content: "file" },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_split",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
              },
            ],
          },
          { type: "text", text: "Found it." },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
    expect(repaired[1].content.map((b) => b.type)).toEqual([
      "tool_use",
      "server_tool_use",
    ]);
    expect(repaired[3].content.map((b) => b.type)).toEqual([
      "web_search_tool_result",
      "text",
    ]);
  });

  test("synthetic web_search_tool_result is placed immediately after its server_tool_use, not at end", () => {
    // Regression: synthetic results appended to the end of the content array
    // get separated from their server_tool_use by ensureToolPairing's split
    // at tool_use boundaries, causing the API to reject with "web_search
    // tool use without a corresponding web_search_tool_result block".
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Search and act" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me search" },
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "openai" },
          },
          {
            type: "server_tool_use",
            id: "stu_2",
            name: "web_search",
            input: { query: "anthropic" },
          },
          { type: "text", text: "Based on my research" },
          {
            type: "tool_use",
            id: "tu_1",
            name: "skill_load",
            input: { skill: "app-builder" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "Skill loaded",
          },
        ],
      },
      // A later assistant message closes the deferral window: the searches
      // never executed, so they are genuine orphans.
      {
        role: "assistant",
        content: [{ type: "text", text: "Skill ready." }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(2);

    const assistantMsg = repaired[1];
    // Synthetic results must appear immediately after their server_tool_use,
    // NOT after the tool_use block at the end
    const blockTypes = assistantMsg.content.map((b) => b.type);
    expect(blockTypes).toEqual([
      "text",
      "server_tool_use",
      "web_search_tool_result", // right after stu_1
      "server_tool_use",
      "web_search_tool_result", // right after stu_2
      "text",
      "tool_use",
    ]);

    // Verify the pairings are correct
    expect(assistantMsg.content[2]).toHaveProperty("tool_use_id", "stu_1");
    expect(assistantMsg.content[4]).toHaveProperty("tool_use_id", "stu_2");
  });

  test("downgrades type-mismatched tool_result for server_tool_use", () => {
    // A tool_result in the user message for a server_tool_use ID is orphaned —
    // server-side results belong in the assistant message
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Search" }] },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "stu_1", content: "wrong type" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    // Synthetic web_search_tool_result added to assistant message
    expect(stats.missingToolResultsInserted).toBe(1);
    // The mismatched tool_result in user message is orphaned (no pending client tool_use)
    expect(stats.orphanToolResultsDowngraded).toBe(1);

    // Assistant message has the server pair
    const assistantMsg = repaired[1];
    expect(
      assistantMsg.content.some((b) => b.type === "web_search_tool_result"),
    ).toBe(true);

    // User message has no web_search_tool_result — the tool_result was downgraded to text
    const userMsg = repaired[2];
    expect(
      userMsg.content.every((b) => b.type !== "web_search_tool_result"),
    ).toBe(true);
    expect(userMsg.content.every((b) => b.type !== "tool_result")).toBe(true);
  });

  test("downgrades orphan web_search_tool_result in assistant message to text", () => {
    // Inverse of the orphan-server_tool_use case. A web_search_tool_result
    // in an assistant message whose tool_use_id has no preceding
    // server_tool_use in the same message would 400 at the API. Downgrade
    // to text so the model still sees the search results.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "search" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Here's what I found." },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_orphan",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc_abc",
              },
            ],
          },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.orphanToolResultsDowngraded).toBe(1);
    expect(stats.missingToolResultsInserted).toBe(0);

    const assistantMsg = repaired[1];
    expect(
      assistantMsg.content.every((b) => b.type !== "web_search_tool_result"),
    ).toBe(true);
    const downgraded = assistantMsg.content.find(
      (b) =>
        b.type === "text" &&
        z
          .looseObject({ text: z.string() })
          .parse(b)
          .text.includes("srvtoolu_orphan"),
    );
    expect(downgraded).toBeDefined();
    // Titles/URLs from the original results must survive the downgrade so
    // the model can still reason about what was searched.
    const text = z.looseObject({ text: z.string() }).parse(downgraded).text;
    expect(text).toContain("Example");
    expect(text).toContain("https://example.com");
  });

  test("preserves all titles/URLs when downgrading multi-result orphan", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "search" }] },
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_multi",
            content: [
              {
                type: "web_search_result",
                url: "https://alpha.test",
                title: "Alpha",
                encrypted_content: "enc_a",
              },
              {
                type: "web_search_result",
                url: "https://beta.test",
                title: "Beta",
                encrypted_content: "enc_b",
              },
            ],
          },
        ],
      },
    ];

    const { messages: repaired } = repairHistory(messages);
    const downgraded: { text: string } | undefined = repaired[1].content.find(
      (b) => b.type === "text",
    );
    expect(downgraded).toBeDefined();
    expect(downgraded!.text).toContain("Alpha");
    expect(downgraded!.text).toContain("https://alpha.test");
    expect(downgraded!.text).toContain("Beta");
    expect(downgraded!.text).toContain("https://beta.test");
    // Must NOT emit the legacy fixed placeholder.
    expect(downgraded!.text).not.toContain("[web search result]");
  });

  test("downgrades error-envelope web_search orphan to a stable marker", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "search" }] },
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_err",
            content: {
              type: "web_search_tool_result_error",
              error_code: "unavailable",
            },
          },
        ],
      },
    ];

    const { messages: repaired } = repairHistory(messages);
    const downgraded: { text: string } | undefined = repaired[1].content.find(
      (b) => b.type === "text",
    );
    expect(downgraded).toBeDefined();
    expect(downgraded!.text).toContain("srvtoolu_err");
    expect(downgraded!.text).toContain("results unavailable");
  });

  test("repairs both orphan directions within the same assistant message", () => {
    // server_tool_use without a result AND a stray wsr from a different id —
    // both must be repaired in one pass.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_missing_result",
            name: "web_search",
            input: { query: "alpha" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_no_use",
            content: [
              { type: "web_search_result", url: "https://x.test", title: "X" },
            ],
          },
        ],
      },
      // A later exchange closes the deferral window for stu_missing_result.
      { role: "user", content: [{ type: "text", text: "and?" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.missingToolResultsInserted).toBe(1);
    expect(stats.orphanToolResultsDowngraded).toBe(1);

    const assistantMsg = repaired[1];
    // Synthetic result inserted immediately after the orphan server_tool_use.
    const blockTypes = assistantMsg.content.map((b) => b.type);
    expect(blockTypes[0]).toBe("server_tool_use");
    expect(blockTypes[1]).toBe("web_search_tool_result");
    expect(assistantMsg.content[1]).toHaveProperty(
      "tool_use_id",
      "stu_missing_result",
    );
    // The orphan wsr is downgraded to text.
    expect(blockTypes[2]).toBe("text");
    expect(
      z.looseObject({ text: z.string() }).parse(assistantMsg.content[2]).text,
    ).toContain("stu_no_use");
  });

  test("downgrades type-mismatched web_search_tool_result for tool_use", () => {
    // A web_search_tool_result paired with a regular tool_use ID is a type mismatch
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "tu_1",
            content: [
              { type: "web_search_result", url: "https://example.com" },
            ],
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(stats.orphanToolResultsDowngraded).toBe(1);
    expect(stats.missingToolResultsInserted).toBe(1);

    const userMsg = repaired[2];
    const trBlocks = userMsg.content.filter((b) => b.type === "tool_result");
    expect(trBlocks).toHaveLength(1);
    expect(trBlocks[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_1",
      is_error: true,
    });
  });
});

describe("repairHistory inputToOutputIndex", () => {
  test("identity mapping for a clean history", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
      { role: "user", content: [{ type: "text", text: "More" }] },
      { role: "assistant", content: [{ type: "text", text: "Sure" }] },
    ];

    const { inputToOutputIndex } = repairHistory(messages);

    expect(inputToOutputIndex).toEqual([0, 1, 2, 3]);
  });

  test("consecutive same-role inputs map to the same output index", () => {
    // The awaiting-user-action surface shape: the turn ends on a
    // user(tool_result-only) row and the user's next real message lands as a
    // second consecutive user row; the merge collapses them into one message.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_1", name: "surface", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "shown" },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Love it — keep going" }],
      },
      { role: "assistant", content: [{ type: "text", text: "Will do" }] },
    ];

    const { messages: repaired, inputToOutputIndex } = repairHistory(messages);

    expect(repaired).toHaveLength(4);
    expect(inputToOutputIndex).toEqual([0, 1, 2, 2, 3]);
  });

  test("synthetic tool_result insertion shifts later outputs without consuming input slots", () => {
    // assistant(tool_use) followed directly by another assistant message —
    // repair inserts a synthetic user(tool_result) between them, so every
    // input from the second assistant on lands one output slot later.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Run it" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "continued" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];

    const { messages: repaired, inputToOutputIndex } = repairHistory(messages);

    expect(repaired).toHaveLength(6);
    expect(repaired[2].role).toBe("user");
    expect(inputToOutputIndex).toEqual([0, 1, 3, 4, 5]);
  });

  test("trailing synthetic tool_result occupies no input slot", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Run it" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
    ];

    const { messages: repaired, inputToOutputIndex } = repairHistory(messages);

    expect(repaired).toHaveLength(3);
    expect(inputToOutputIndex).toEqual([0, 1]);
  });

  test("deepRepairHistory returns no mapping — its pre-passes are untraceable", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "text", text: "leading" }] },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ];

    const { inputToOutputIndex } = deepRepairHistory(messages);

    expect(inputToOutputIndex).toBeUndefined();
  });
});

describe("deepRepairHistory", () => {
  test("merges consecutive same-role messages", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "user", content: [{ type: "text", text: "World" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { messages: repaired } = deepRepairHistory(messages);

    expect(repaired).toHaveLength(2);
    expect(repaired[0].role).toBe("user");
    expect(repaired[0].content).toHaveLength(2);
    expect(repaired[1].role).toBe("assistant");
  });

  test("strips leading assistant messages", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "text", text: "Stale" }] },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { messages: repaired } = deepRepairHistory(messages);

    expect(repaired).toHaveLength(2);
    expect(repaired[0].role).toBe("user");
  });

  test("removes empty messages", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { messages: repaired } = deepRepairHistory(messages);

    expect(repaired).toHaveLength(2);
    expect(repaired[0].role).toBe("user");
    expect(repaired[1].role).toBe("assistant");
    expect(repaired[1].content[0]).toEqual({ type: "text", text: "Hi" });
  });

  test("removes blank text messages so blank assistant tails become user-terminal", () => {
    /** Blank-text assistant turns carry nothing a provider can serialize. */

    // GIVEN a history whose assistant turns hold only whitespace text
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "  \n" }] },
      { role: "user", content: [{ type: "text", text: "Continue" }] },
      { role: "assistant", content: [{ type: "text", text: "" }] },
    ];

    // WHEN it is deep-repaired
    const { messages: repaired } = deepRepairHistory(messages);

    // THEN only the merged user turn survives
    expect(repaired).toHaveLength(1);
    expect(repaired[0].role).toBe("user");
    expect(repaired[0].content).toEqual([
      { type: "text", text: "Hello" },
      { type: "text", text: "Continue" },
    ]);
  });

  test("preserves a non-empty assistant tail by default", () => {
    /** Providers that accept an assistant-terminal history keep the reply. */

    // GIVEN a history ending with a real assistant reply
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    // WHEN it is deep-repaired without a user-terminal requirement
    const { messages: repaired } = deepRepairHistory(messages);

    // THEN the reply is kept
    expect(repaired).toEqual(messages);
  });

  test("drops a non-empty assistant tail when user-terminal history is required", () => {
    /** Providers rejecting a model-terminal request get a user-terminal history. */

    // GIVEN a history ending with a real assistant reply
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    // WHEN it is deep-repaired for a provider requiring a user-terminal history
    const { messages: repaired } = deepRepairHistory(messages, {
      requireUserTerminal: true,
    });

    // THEN the trailing reply is dropped
    expect(repaired).toEqual([messages[0]]);
  });

  test("drops multiple trailing assistant messages and allows an assistant-only history to empty", () => {
    /** The whole assistant tail is dropped, even when nothing is left. */

    // GIVEN a history ending with several assistant turns
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "One" }] },
      { role: "assistant", content: [{ type: "text", text: "Two" }] },
    ];

    // WHEN it is deep-repaired for a provider requiring a user-terminal history
    const { messages: repaired } = deepRepairHistory(messages, {
      requireUserTerminal: true,
    });

    // THEN every trailing assistant turn is gone
    expect(repaired).toEqual([messages[0]]);

    // AND an assistant-only history repairs to an empty history
    expect(
      deepRepairHistory(messages.slice(1), { requireUserTerminal: true })
        .messages,
    ).toEqual([]);
  });

  test("applies standard repair after deep pass", () => {
    // Consecutive assistant messages with tool_use but missing tool_result
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      { role: "user", content: [{ type: "text", text: "more context" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const { messages: repaired, stats } = deepRepairHistory(messages);

    // User messages merged, then tool_result inserted between assistants
    expect(repaired[0].role).toBe("user");
    expect(repaired[0].content).toHaveLength(2);
    expect(stats.missingToolResultsInserted).toBe(1);
  });

  test("no-op for already-valid history", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { messages: repaired, stats } = deepRepairHistory(messages);

    expect(repaired).toEqual(messages);
    expect(stats.assistantToolResultsMigrated).toBe(0);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
  });
});

describe("isRepairableOrderingError", () => {
  test("matches Anthropic tool ordering rejections", () => {
    expect(
      isRepairableOrderingError(
        "Requests which include `tool_use` blocks must have a corresponding `tool_result` block in the next message.",
      ),
    ).toBe(true);
    expect(
      isRepairableOrderingError(
        "messages.5: tool_result block references tool_use_id toolu_abc which was not found",
      ),
    ).toBe(true);
  });

  test("matches the OpenAI Responses orphan function_call_output rejection", () => {
    expect(
      isRepairableOrderingError(
        "No tool call found for function call output with call_id call_abc123.",
      ),
    ).toBe(true);
  });

  test("matches the OpenAI Chat Completions orphan tool_call_id rejection", () => {
    expect(
      isRepairableOrderingError(
        "Invalid parameter: 'tool_call_id' of 'call_abc123' not found in 'tool_calls' of previous message.",
      ),
    ).toBe(true);
  });

  test("matches user-terminal history rejections", () => {
    /** A model-terminal rejection is recognized as repairable. */

    // GIVEN Gemini's rejection of a request ending with a model turn
    const message = "Requests ending with a model turn are not supported.";

    // WHEN the message is classified
    // THEN it is repairable and identified as a user-terminal requirement
    expect(isRepairableOrderingError(message)).toBe(true);
    expect(isUserTerminalHistoryError(message)).toBe(true);

    // AND an unrelated provider error is not
    expect(
      isUserTerminalHistoryError("The provider returned an unrelated error"),
    ).toBe(false);
  });

  test("does not match unrelated provider errors", () => {
    expect(isRepairableOrderingError("Rate limit exceeded")).toBe(false);
    expect(
      isRepairableOrderingError("Request too large for model context window"),
    ).toBe(false);
  });
});

describe("history-repair observability", () => {
  test("stats are all zero for valid history (no logs should be emitted)", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { stats } = repairHistory(messages);

    expect(stats.assistantToolResultsMigrated).toBe(0);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
    expect(stats.consecutiveSameRoleMerged).toBe(0);
  });

  test("stats are non-zero only when repairs are applied", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: {} },
          { type: "tool_result", tool_use_id: "tu_bad", content: "stale" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_orphan", content: "orphan" },
        ],
      },
    ];

    const { stats } = repairHistory(messages);

    // assistantToolResultsMigrated: 1 (tu_bad migrated from assistant message)
    expect(stats.assistantToolResultsMigrated).toBe(1);
    // missingToolResultsInserted: 1 (tu_1 had no matching result in next user msg)
    // but actually the orphan tu_orphan is downgraded, and tu_1 is injected
    expect(stats.missingToolResultsInserted).toBe(1);
    // orphanToolResultsDowngraded: 1 (tu_orphan doesn't match tu_1)
    expect(stats.orphanToolResultsDowngraded).toBe(1);

    // All counters > 0 → log would be emitted
    const shouldLog =
      stats.assistantToolResultsMigrated > 0 ||
      stats.missingToolResultsInserted > 0 ||
      stats.orphanToolResultsDowngraded > 0 ||
      stats.consecutiveSameRoleMerged > 0;
    expect(shouldLog).toBe(true);
  });
});

/**
 * Persisted-count accounting when a synthetic context-summary message heads
 * the history.
 *
 * The summary head (minted by `createContextSummaryMessage` on reload/fork
 * inheritance, or by a prior compaction pass in the same process) has no DB
 * row, so `compactedPersistedMessages` must exclude it — otherwise every
 * compaction over an already-summarized history advances the persisted
 * `contextCompactedMessageCount` one row too far and silently drops the
 * first kept message on the next reload.
 *
 * Runs the real compactor arithmetic through `ContextWindowManager` with a
 * canned provider response — only the provider call is seeded.
 */

function turnTimestamp(turn: number): string {
  const minute = String(turn % 60).padStart(2, "0");
  return `2026-05-21 (Thursday) 10:${minute}:00 -05:00 (America/Chicago)`;
}

function userTurn(turn: number, body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: ${turnTimestamp(
          turn,
        )}\n</turn_context>\n[U${turn}] ${body}`,
      },
    ],
  };
}

function assistantTurn(turn: number, body: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: `[A${turn}] ${body}` }],
  };
}

/** Fixed-boundary responses carry no `<tail_start>` — the caller owns the cut. */
const FIXED_RESPONSE = `<compaction_result>
<summary>
Alice and Bob's earlier discussion, remembered in my own voice.
</summary>
<key_state>
- Nothing critical pending.
</key_state>
</compaction_result>`;

function responseWithTailStart(tailTurn: number, preview: string): string {
  return `<compaction_result>
<summary>
Alice and Bob's earlier discussion, remembered in my own voice.
</summary>
<key_state>
- Nothing critical pending.
</key_state>
<tail_start timestamp="${turnTimestamp(tailTurn)}" preview="${preview}" />
</compaction_result>`;
}

/** Provider that answers each call with the next queued response. */
function makeProvider(responses: string[]): Provider {
  const queue = [...responses];
  return {
    name: "mock-provider",
    sendMessage: async () => {
      const response = queue.shift();
      if (response === undefined) {
        throw new Error("Provider called more times than responses queued");
      }
      return {
        content: [{ type: "text", text: response }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
      };
    },
  };
}

function buildManager(provider: Provider): ContextWindowManager {
  return new ContextWindowManager({
    provider,
    config: {
      enabled: true,
      maxInputTokens: 200_000,
      targetBudgetRatio: 0.3,
      compactThreshold: 0.8,
      summaryBudgetRatio: 0.05,
      overflowRecovery: {
        enabled: true,
        safetyMarginRatio: 0.05,
        maxAttempts: 3,
        interactiveLatestTurnCompression: "summarize",
        nonInteractiveLatestTurnCompression: "summarize",
      },
    },
    conversationId: "conv-test",
  });
}

/**
 * The in-memory view of a conversation with 10 persisted rows whose first 3
 * are already compacted: a rehydrated summary head followed by rows 3..9.
 * History index = 1 + (row - 3); row 7 lives at index 5.
 */
function historyWithSummaryHead(): Message[] {
  return [
    createContextSummaryMessage("Prior summary covering rows 0-2."),
    userTurn(3, "Alice asks about onboarding"),
    assistantTurn(4, "assistant replies"),
    userTurn(5, "Alice follows up"),
    assistantTurn(6, "assistant replies again"),
    userTurn(7, "Alice changes topic"),
    assistantTurn(8, "assistant answers the new topic"),
    userTurn(9, "Alice wraps up"),
  ];
}

describe("compactedPersistedMessages excludes the synthetic summary head", () => {
  test("fixed boundary over a rehydrated summary head", async () => {
    // GIVEN 10 persisted rows with contextCompactedMessageCount 3 and a
    // summary head, and the user picking row 7 ("summarize up to here") —
    // history index 5
    const messages = historyWithSummaryHead();
    const manager = buildManager(makeProvider([FIXED_RESPONSE]));

    // WHEN the fixed-boundary pass runs
    const result = await manager.maybeCompact(messages, undefined, {
      fixedTailStartIndex: 5,
    });

    // THEN the head is folded into the summary but not counted as a DB row:
    // the persisted count advances 3 → 3 + 4 = 7 (rows 3..6), never 8
    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(5);
    expect(result.compactedPersistedMessages).toBe(4);
    expect(result.preservedTailMessages).toBe(3);
  });

  test("model-chosen tail over a rehydrated summary head", async () => {
    // GIVEN the same history, compacting via the model-chosen `<tail_start>`
    // pointing at row 7 (history index 5)
    const messages = historyWithSummaryHead();
    const manager = buildManager(
      makeProvider([responseWithTailStart(7, "Alice changes topic")]),
    );

    // WHEN a forced auto-path pass runs
    const result = await manager.maybeCompact(messages, undefined, {
      force: true,
    });

    // THEN the shared arithmetic excludes the head on this path too
    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(5);
    expect(result.compactedPersistedMessages).toBe(4);
  });

  test("second in-process pass over a compaction-minted summary head", async () => {
    // GIVEN a history already compacted once in this process — its head is
    // the summary message the compactor itself minted, not a reload artifact
    const manager = buildManager(
      makeProvider([FIXED_RESPONSE, FIXED_RESPONSE]),
    );
    const first = await manager.maybeCompact(
      historyWithSummaryHead(),
      undefined,
      { fixedTailStartIndex: 5 },
    );
    expect(first.compacted).toBe(true);
    // [minted summary, row 7, row 8, row 9]
    expect(first.messages.length).toBe(4);

    // WHEN a second fixed-boundary pass cuts at row 9 (history index 3, a
    // clean user boundary the tool-pairing walk leaves in place)
    const second = await manager.maybeCompact(first.messages, undefined, {
      fixedTailStartIndex: 3,
    });

    // THEN only rows 7-8 count as compacted-persisted — the minted head does not
    expect(second.compacted).toBe(true);
    expect(second.compactedMessages).toBe(3);
    expect(second.compactedPersistedMessages).toBe(2);
  });

  test("repaired history — the structural marker catches a rebuilt rehydrated head", async () => {
    // GIVEN the same rehydrated history after the per-turn history-repair
    // pass, which copies content into fresh message wrappers — WeakSet
    // identity is lost and only the `<context_summary>` marker remains
    const { messages } = repairHistory(historyWithSummaryHead());
    expect(messages.length).toBe(8);
    const manager = buildManager(makeProvider([FIXED_RESPONSE]));

    // WHEN a fixed-boundary pass runs over the repaired array
    const result = await manager.maybeCompact(messages, undefined, {
      fixedTailStartIndex: 5,
    });

    // THEN the head is still excluded from the persisted count
    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(5);
    expect(result.compactedPersistedMessages).toBe(4);
  });

  test("repaired history — a compactor-minted head is excluded on the next pass", async () => {
    // GIVEN a history compacted once in this process, then run through
    // history repair (the per-turn default) before the next compaction —
    // the compactor-minted head must carry the structural marker or this
    // pass counts it as a persisted row
    const manager = buildManager(
      makeProvider([FIXED_RESPONSE, FIXED_RESPONSE]),
    );
    const first = await manager.maybeCompact(
      historyWithSummaryHead(),
      undefined,
      { fixedTailStartIndex: 5 },
    );
    expect(first.compacted).toBe(true);
    const { messages: repaired } = repairHistory(first.messages);
    // [minted summary, row 7, row 8, row 9] — alternating roles, no merges
    expect(repaired.length).toBe(4);

    // WHEN a second fixed-boundary pass cuts at row 9 (history index 3)
    const second = await manager.maybeCompact(repaired, undefined, {
      fixedTailStartIndex: 3,
    });

    // THEN only rows 7-8 count as compacted-persisted
    expect(second.compacted).toBe(true);
    expect(second.compactedMessages).toBe(3);
    expect(second.compactedPersistedMessages).toBe(2);
  });

  test("fork-inherited prefix is not double-counted with the summary head", async () => {
    // GIVEN a forked conversation whose seeded non-persisted prefix (2)
    // already includes its inherited summary head
    const messages: Message[] = [
      createContextSummaryMessage("Inherited summary from the parent."),
      assistantTurn(0, "inherited assistant context with no DB row"),
      userTurn(1, "Alice's first persisted message"),
      assistantTurn(2, "assistant replies"),
      userTurn(3, "Alice follows up"),
      assistantTurn(4, "assistant replies again"),
    ];
    const manager = buildManager(makeProvider([FIXED_RESPONSE]));
    manager.seedNonPersistedPrefix(2);

    // WHEN a fixed-boundary pass compacts past the whole inherited prefix
    const result = await manager.maybeCompact(messages, undefined, {
      fixedTailStartIndex: 4,
    });

    // THEN the prefix is subtracted once (the seed subsumes its own head):
    // compactable = [summary, inherited, row, row] → 2 persisted rows
    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(4);
    expect(result.compactedPersistedMessages).toBe(2);
  });

  test("partially consumed fork prefix — a later pass counts minted head plus remaining seed", async () => {
    // GIVEN a fork whose seeded 2-message prefix was only partially consumed:
    // the first pass folds just the inherited summary head, leaving one
    // seeded message behind a freshly minted head
    const messages: Message[] = [
      createContextSummaryMessage("Inherited summary from the parent."),
      userTurn(0, "inherited user context with no DB row"),
      userTurn(1, "Alice's first persisted message"),
      assistantTurn(2, "assistant replies"),
      userTurn(3, "Alice follows up"),
      assistantTurn(4, "assistant replies again"),
    ];
    const manager = buildManager(
      makeProvider([FIXED_RESPONSE, FIXED_RESPONSE]),
    );
    manager.seedNonPersistedPrefix(2);
    // Cut at the inherited user message (index 1) — a user boundary the
    // tool-pairing back-walk leaves in place
    const first = await manager.maybeCompact(messages, undefined, {
      fixedTailStartIndex: 1,
    });
    expect(first.compacted).toBe(true);
    expect(first.compactedMessages).toBe(1);
    expect(first.compactedPersistedMessages).toBe(0);
    // [minted summary, inherited user message, rows 1-4]
    expect(first.messages.length).toBe(6);

    // WHEN a second pass compacts past both the minted head and the
    // remaining seeded message (cut at row 3 — history index 4)
    const second = await manager.maybeCompact(first.messages, undefined, {
      fixedTailStartIndex: 4,
    });

    // THEN the non-persisted lead is minted head + remaining seed = 2, so
    // exactly rows 1-2 count as persisted — a max() of the two spans would
    // under-count the lead and drop a kept row on reload
    expect(second.compacted).toBe(true);
    expect(second.compactedMessages).toBe(4);
    expect(second.compactedPersistedMessages).toBe(2);
  });

  test("a pass that compacts only the minted head leaves the remaining seed intact", async () => {
    // GIVEN a fork in the disjoint regime — [minted head, remaining seed,
    // rows] — with exactly one seeded message left
    const messages: Message[] = [
      createContextSummaryMessage("Inherited summary from the parent."),
      userTurn(0, "inherited user context with no DB row"),
      userTurn(1, "Alice's first persisted message"),
      assistantTurn(2, "assistant replies"),
      userTurn(3, "Alice follows up"),
      assistantTurn(4, "assistant replies again"),
    ];
    const manager = buildManager(
      makeProvider([FIXED_RESPONSE, FIXED_RESPONSE, FIXED_RESPONSE]),
    );
    manager.seedNonPersistedPrefix(2);
    // First pass consumes the seed's inherited summary head, entering the
    // disjoint regime with 1 seeded message behind a freshly minted head
    const first = await manager.maybeCompact(messages, undefined, {
      fixedTailStartIndex: 1,
    });
    expect(first.compacted).toBe(true);
    expect(manager.nonPersistedPrefixCount).toBe(1);

    // WHEN a pass compacts ONLY the minted head (cut at the seeded user
    // message, history index 1) — no seed message is folded away
    const second = await manager.maybeCompact(first.messages, undefined, {
      fixedTailStartIndex: 1,
    });

    // THEN the head position is not charged against the seed
    expect(second.compacted).toBe(true);
    expect(second.compactedMessages).toBe(1);
    expect(second.compactedPersistedMessages).toBe(0);
    expect(manager.nonPersistedPrefixCount).toBe(1);

    // AND the next pass still counts minted head + surviving seed as the
    // non-persisted lead: compacting [head, seed, rows 1-2] (cut at row 3,
    // history index 4) yields exactly 2 persisted rows — an over-consumed
    // seed would report 3 and slice a kept row out on reload
    const third = await manager.maybeCompact(second.messages, undefined, {
      fixedTailStartIndex: 4,
    });
    expect(third.compacted).toBe(true);
    expect(third.compactedMessages).toBe(4);
    expect(third.compactedPersistedMessages).toBe(2);
    expect(manager.nonPersistedPrefixCount).toBe(0);
  });

  test("emergency compaction over a rehydrated summary head", async () => {
    // GIVEN a mid-turn overflow history led by a rehydrated summary head,
    // with the last tool pair anchoring the emergency split at index 2
    const messages: Message[] = [
      createContextSummaryMessage("Prior summary covering rows 0-2."),
      userTurn(3, "Alice asks for a command run"),
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "X", name: "Bash", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "X", content: "ok" }],
      },
    ];
    // The emergency prompt requests no `<tail_start>` — the canned response
    // mirrors a prompt-following model and must still parse.
    const manager = buildManager(makeProvider([FIXED_RESPONSE]));

    // WHEN emergency compaction runs
    const result = await manager.emergencyCompact(messages, {
      previousEstimatedInputTokens: 190_000,
    });

    // THEN the compacted prefix [head, row 3] counts one persisted row
    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(2);
    expect(result.compactedPersistedMessages).toBe(1);
  });
});

mock.module("../../daemon/conversation-registry.js", () => ({
  findConversationOrSubagent: () => ({
    systemPrompt: "you are a test assistant",
  }),
}));
mock.module("../../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  getMessages: () => [],
}));
mock.module("../../persistence/attachments-store.js", () => ({
  getAttachmentMetadataForMessage: () => [],
  getAttachmentContent: () => null,
}));
mock.module("../../persistence/llm-request-log-store.js", () => ({
  recordRequestLog: () => {},
}));

describe("pre-run history repair", () => {
  test("missing tool_result after tool_use gets synthesized", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "First" }],
      },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      // Missing tool_result user message
      {
        role: "user",
        content: [{ type: "text", text: "Next question" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    // The user message after the assistant should now contain a tool_result
    const assistantIdx = repaired.findIndex((m) =>
      m.content.some((b) => b.type === "tool_use"),
    );
    const nextUser = repaired[assistantIdx + 1];
    expect(nextUser).toBeDefined();
    expect(nextUser.role).toBe("user");

    const hasResult = nextUser.content.some(
      (b) => b.type === "tool_result" && b.tool_use_id === "tu_1",
    );
    expect(hasResult).toBe(true);
    expect(stats.missingToolResultsInserted).toBe(1);
  });

  test("trailing tool_use with no following message gets synthetic result appended", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Do something" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_2",
            name: "bash",
            input: { cmd: "echo hi" },
          },
        ],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toHaveLength(3);
    const syntheticUser = repaired[2];
    expect(syntheticUser.role).toBe("user");
    expect(
      syntheticUser.content.some(
        (b) => b.type === "tool_result" && b.tool_use_id === "tu_2",
      ),
    ).toBe(true);
    expect(stats.missingToolResultsInserted).toBe(1);
  });

  test("tool_result in assistant message gets migrated to user message", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_3",
            name: "bash",
            input: { cmd: "ls" },
          },
          {
            type: "tool_result",
            tool_use_id: "tu_3",
            content: "file.txt",
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Thanks" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    // Assistant message should no longer contain tool_result
    const assistant = repaired.find((m) => m.role === "assistant")!;
    expect(assistant.content.every((b) => b.type !== "tool_result")).toBe(true);

    // A user message between assistant and final user should have the result
    const assistantIdx = repaired.indexOf(assistant);
    const nextUser = repaired[assistantIdx + 1];
    expect(nextUser.role).toBe("user");
    expect(
      nextUser.content.some(
        (b) => b.type === "tool_result" && b.tool_use_id === "tu_3",
      ),
    ).toBe(true);
    expect(stats.assistantToolResultsMigrated).toBe(1);
  });

  test("consecutive same-role messages get merged", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "First" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Second" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Reply" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toHaveLength(2);
    expect(repaired[0].role).toBe("user");
    expect(repaired[0].content).toHaveLength(2);
    expect(stats.consecutiveSameRoleMerged).toBe(1);
  });

  test("clean history passes through unchanged", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Hi there" }],
      },
    ];

    const { messages: repaired, stats } = repairHistory(messages);

    expect(repaired).toHaveLength(2);
    expect(stats.missingToolResultsInserted).toBe(0);
    expect(stats.assistantToolResultsMigrated).toBe(0);
    expect(stats.orphanToolResultsDowngraded).toBe(0);
    expect(stats.consecutiveSameRoleMerged).toBe(0);
  });
});

// Mutable store so each test can configure its own messages
let mockDbMessages: Array<{
  id: string;
  role: string;
  content: unknown;
  metadata?: string | null;
}> = [];
let mockConversation: Record<string, unknown> | null = null;
let nextMockMessageId = 1;

function makeConversation(): Conversation {
  const provider = {
    name: "mock",
    sendMessage: async () => ({
      content: [],
      model: "mock",
      usage: { inputTokens: 0, outputTokens: 0 },
      stopReason: "end_turn",
    }),
  };
  const conv = new Conversation(
    "conv-1",
    provider,
    "system prompt",
    () => {},
    "/tmp",
    { maxTokens: 4096 },
  );
  // Default to guardian trust so history repair tests load all messages.
  // Tests that exercise untrusted-actor filtering override this explicitly.
  conv.setTrustContext({ trustClass: "guardian", sourceChannel: "cadet" });
  return conv;
}

describe("loadFromDb history repair", () => {
  beforeEach(() => {
    nextMockMessageId = 1;
  });

  test("repairs corrupt persisted history: missing tool_result inserted", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        id: "m2",
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      // Missing user message with tool_result for tu_1
      {
        id: "m3",
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    // Repair should have inserted a synthetic user message with tool_result
    expect(messages).toHaveLength(4);
    expect(messages[2].role).toBe("user");
    const trBlocks = messages[2].content.filter(
      (b) => b.type === "tool_result",
    );
    expect(trBlocks).toHaveLength(1);
    expect(trBlocks[0].type === "tool_result" && trBlocks[0].tool_use_id).toBe(
      "tu_1",
    );
  });

  test("valid history remains unchanged", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    const validMessages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "read", input: { path: "/a" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }],
      },
      { role: "assistant", content: [{ type: "text", text: "Got it" }] },
    ];

    mockDbMessages = validMessages.map((m, i) => ({
      id: `m${i}`,
      role: m.role,
      content: JSON.stringify(m.content),
    }));

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toEqual(validMessages);
  });

  test("invalid JSON content does not crash load path", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      { id: "m1", role: "user", content: "this is not valid json {{{" },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Hi" }],
      },
    ];

    const conversation = makeConversation();
    // Should not throw
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toHaveLength(2);
    // The broken message should have been replaced with a text block
    expect(messages[0].content[0].type).toBe("text");
    expect(
      messages[0].content[0].type === "text" && messages[0].content[0].text,
    ).toBe("this is not valid json {{{");
  });

  test("non-array JSON content is wrapped in a text block", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      { id: "m1", role: "user", content: '"hello"' },
      { id: "m2", role: "assistant", content: "42" },
      { id: "m3", role: "user", content: "{}" },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toHaveLength(4);
    // String JSON unwraps to its parsed value (uniform resolver semantics)
    expect(messages[0].content).toEqual([{ type: "text", text: "hello" }]);
    // Number JSON should be wrapped
    expect(messages[1].content).toEqual([{ type: "text", text: "42" }]);
    // Object JSON should be wrapped
    expect(messages[2].content).toEqual([{ type: "text", text: "{}" }]);
    // Valid array content should pass through
    expect(messages[3].content).toEqual([{ type: "text", text: "Done" }]);
  });

  test("assistant-role tool_result blocks are stripped during load", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        id: "m2",
        role: "assistant",
        content: [
          { type: "text", text: "Sure" },
          { type: "tool_result", tool_use_id: "tu_x", content: "stale" },
        ],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toHaveLength(2);
    expect(messages[1].content).toEqual([{ type: "text", text: "Sure" }]);
  });

  test("untrusted actor load hides guardian-provenance history and context summary", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: "Sensitive guardian summary",
      contextCompactedMessageCount: 3,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Guardian secret question" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "guardian",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Guardian-only answer" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "guardian",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "Untrusted follow-up" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "unknown",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Untrusted-safe reply" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "unknown",
          provenanceSourceChannel: "telegram",
        }),
      },
    ];

    const conversation = makeConversation();
    conversation.setTrustContext({
      trustClass: "unknown",
      sourceChannel: "telegram",
    });
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toEqual([
      { type: "text", text: "Untrusted follow-up" },
    ]);
    expect(messages[1].role).toBe("assistant");
    expect(messages[1].content).toEqual([
      { type: "text", text: "Untrusted-safe reply" },
    ]);
  });

  test("ensureActorScopedHistory reloads when actor role changes", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Guardian question" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "guardian",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Guardian answer" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "guardian",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "Unverified ping" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "unknown",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Unverified reply" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "unknown",
          provenanceSourceChannel: "telegram",
        }),
      },
    ];

    const conversation = makeConversation();

    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "telegram",
    });
    await conversation.ensureActorScopedHistory();
    expect(conversation.getMessages()).toHaveLength(4);

    conversation.setTrustContext({
      trustClass: "unknown",
      sourceChannel: "telegram",
    });
    await conversation.ensureActorScopedHistory();
    const downgradedMessages = conversation.getMessages();
    expect(downgradedMessages).toHaveLength(2);
    expect(downgradedMessages[0].content).toEqual([
      { type: "text", text: "Unverified ping" },
    ]);
    expect(downgradedMessages[1].content).toEqual([
      { type: "text", text: "Unverified reply" },
    ]);
  });

  test("a stored reaction row loads as rendered text, not the sentinel", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Deploy is done" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.1",
            eventKind: "message",
          }),
        }),
      },
      {
        id: "m2",
        role: "user",
        content: [{ type: "text", text: "[reaction]" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.1",
              emoji: "thumbsup",
              op: "added",
              actorDisplayName: "Alice",
            },
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    // History repair merges the two adjacent user rows into one message;
    // what matters is that the model reads the rendered fact, never the
    // sentinel.
    const allText = messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allText).not.toContain("[reaction]");
    expect(allText).toContain(
      'Alice reacted with :thumbsup: to the message "Deploy is done"',
    );
    expect(allText).toContain("<external_content");
  });

  test("markHistoryStale makes the next ensureActorScopedHistory reload", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Hi" }],
      },
    ];

    const conversation = makeConversation();
    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "telegram",
    });
    await conversation.loadFromDb();
    expect(conversation.getMessages()).toHaveLength(2);

    // A channel event lands straight in the store while the conversation
    // stays resident.
    mockDbMessages.push({
      id: "m3",
      role: "user",
      content: [{ type: "text", text: "[reaction]" }],
    });

    // Same actor, no stale mark: the resident history is reused.
    await conversation.ensureActorScopedHistory();
    expect(conversation.getMessages()).toHaveLength(2);

    conversation.markHistoryStale();
    await conversation.ensureActorScopedHistory();
    expect(conversation.getMessages()).toHaveLength(3);
  });

  test("a deleted row loads as the deletion marker, not its original text", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [
          { type: "text", text: "Please forget this password: hunter2" },
        ],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.1",
            eventKind: "message",
            deletedAt: 1700000001000,
          }),
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Understood" }],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const allText = conversation
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allText).toContain("[This message was deleted]");
    expect(allText).not.toContain("hunter2");
  });

  test("the assistant's own deleted post keeps its content plus a visibility marker", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "What time is the meeting?" }],
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "The meeting is at 3pm." }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.2",
            eventKind: "message",
            deletedAt: 1700000001000,
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const assistantRow = conversation
      .getMessages()
      .find((m) => m.role === "assistant");
    const texts = (assistantRow?.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""));
    // Erasure is for a retracted user message; the assistant's own words
    // stay (it did say them), and the rendered fact is lost visibility.
    expect(texts.join("\n")).toContain("The meeting is at 3pm.");
    expect(texts.join("\n")).toContain(
      "[This message was deleted from the channel and is no longer visible to participants]",
    );
  });

  test("a reaction never quotes a target that was later deleted", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "secret text" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.1",
            eventKind: "message",
            deletedAt: 1700000001000,
          }),
        }),
      },
      {
        id: "m2",
        role: "user",
        content: [{ type: "text", text: "[reaction]" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.1",
              emoji: "thumbsup",
              op: "added",
              actorDisplayName: "Alice",
            },
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const allText = conversation
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allText).toContain("reacted with :thumbsup: to an earlier message");
    expect(allText).not.toContain("secret text");
  });

  test("a reaction naming a later post of a split reply still quotes it", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "Deploy finished cleanly." }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.1",
            additionalMessageIds: ["555.2"],
            eventKind: "message",
          }),
        }),
      },
      {
        id: "m2",
        role: "user",
        content: [{ type: "text", text: "[reaction]" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.2",
              emoji: "tada",
              op: "added",
              actorDisplayName: "Alice",
            },
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const allText = conversation
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allText).toContain(":tada:");
    // The quote resolves through the split reply's later post id: the line
    // never degrades to the unresolved "an earlier message" form.
    expect(allText).not.toContain("an earlier message");
  });

  test("a partially deleted split reply quotes only its surviving posts", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    const reactionRow = (target: string, emoji: string, id: string) => ({
      id,
      role: "user",
      content: [{ type: "text", text: "[reaction]" }],
      metadata: JSON.stringify({
        providerMeta: JSON.stringify({
          source: "discord",
          conversationExternalId: "chan-1",
          eventKind: "reaction",
          reaction: {
            targetMessageId: target,
            emoji,
            op: "added",
            actorDisplayName: "Alice",
          },
        }),
      }),
    });
    mockDbMessages = [
      {
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "Deploy finished cleanly." }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.1",
            additionalMessageIds: ["555.2"],
            deletedMessageIds: ["555.2"],
            eventKind: "message",
          }),
        }),
      },
      // Reaction on the surviving post: still quotable.
      reactionRow("555.1", "tada", "m2"),
      // Reaction on the deleted post: degrades to the unresolved form
      // rather than quoting content no longer on the channel.
      reactionRow("555.2", "eyes", "m3"),
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const allText = conversation
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    // The row itself is NOT fully deleted: its content stays.
    expect(allText).toContain("Deploy finished cleanly.");
    // :tada: (surviving target) quotes; :eyes: (deleted target) does not.
    const tadaLine = allText
      .split("\n")
      .find((line) => line.includes(":tada:"));
    const eyesLine = allText
      .split("\n")
      .find((line) => line.includes(":eyes:"));
    expect(tadaLine).toContain("Deploy finished cleanly.");
    expect(eyesLine).toContain("an earlier message");
  });

  test("the assistant's own reaction row renders second-person", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "great work" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "555.9",
            eventKind: "message",
          }),
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "[reaction]" }],
        metadata: JSON.stringify({
          messageKind: "reaction",
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.9",
              emoji: "🎉",
              op: "added",
            },
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const allText = conversation
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allText).not.toContain("[reaction]");
    expect(allText).toContain("You reacted with 🎉 to this message:");
    // The quoted target is sender text and stays fenced even in the
    // assistant's own row.
    expect(allText).toContain("great work");
    expect(allText).toContain("<external_content");
  });

  test("a reaction row does not count as a turn on rehydration", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Hi" }],
      },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "[reaction]" }],
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.1",
              emoji: "thumbsup",
              op: "added",
            },
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    // One real user message; the reaction row never dispatched a turn, so
    // the rehydrated counter must match the live counter's one increment.
    expect(conversation.turnCount).toBe(1);
  });

  test("a slackMeta-shaped reaction row renders with its actor id as origin", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "[reaction]" }],
        metadata: JSON.stringify({
          slackMeta: JSON.stringify({
            source: "slack",
            channelId: "C123",
            channelTs: "1700000000.111111",
            eventKind: "reaction",
            actorExternalUserId: "U_REACTOR",
            displayName: "Alice",
            reaction: {
              emoji: "tada",
              targetChannelTs: "1700000000.111111",
              op: "added",
              actorDisplayName: "Alice",
            },
          }),
        }),
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const allText = conversation
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allText).toContain("Alice reacted with :tada:");
    expect(allText).toContain('origin="U_REACTOR"');
  });

  test("persistUserMessage reloads actor-scoped history before persisting on role switch", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Guardian-only question" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "guardian",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Guardian-only answer" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "guardian",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "Unverified ping" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "unknown",
          provenanceSourceChannel: "telegram",
        }),
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Unverified reply" }],
        metadata: JSON.stringify({
          provenanceTrustClass: "unknown",
          provenanceSourceChannel: "telegram",
        }),
      },
    ];

    const conversation = makeConversation();

    conversation.setTrustContext({
      trustClass: "unknown",
      sourceChannel: "telegram",
    });
    await conversation.ensureActorScopedHistory();
    expect(conversation.getMessages()).toHaveLength(2);

    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "telegram",
    });
    await conversation.persistUserMessage({ content: "Guardian follow-up" });
    const messagesAfterPersist = conversation.getMessages();

    expect(messagesAfterPersist).toHaveLength(5);
    expect(messagesAfterPersist[0].content).toEqual([
      { type: "text", text: "Guardian-only question" },
    ]);
    expect(messagesAfterPersist[1].content).toEqual([
      { type: "text", text: "Guardian-only answer" },
    ]);
    expect(messagesAfterPersist[4].content).toEqual([
      { type: "text", text: "Guardian follow-up" },
    ]);
  });
});

describe("loadFromDb turn-count rehydration", () => {
  beforeEach(() => {
    nextMockMessageId = 1;
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
  });

  const userText = (text: string) => ({
    role: "user",
    content: [{ type: "text", text }],
  });
  const assistantText = (text: string) => ({
    role: "assistant",
    content: [{ type: "text", text }],
  });
  const assistantToolUse = (id: string) => ({
    role: "assistant",
    content: [{ type: "tool_use", id, name: "bash", input: { cmd: "ls" } }],
  });
  const toolResult = (id: string) => ({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
  });
  const withIds = (msgs: Array<{ role: string; content: unknown }>) =>
    msgs.map((m, i) => ({ id: `m${i}`, ...m }));

  test("restores turnCount from persisted history rather than resetting to 0", async () => {
    // Three completed human turns persisted before this conversation object
    // was (re)created — e.g. after an idle eviction or daemon restart.
    mockDbMessages = withIds([
      userText("Hello"),
      assistantText("Hi"),
      userText("How are you?"),
      assistantText("Good"),
      userText("Bye"),
      assistantText("Later"),
    ]);

    const conversation = makeConversation();
    // Fresh object starts at 0 (the bug: it would stay 0 after reload).
    expect(conversation.turnCount).toBe(0);

    await conversation.loadFromDb();

    expect(conversation.turnCount).toBe(3);
  });

  test("counts a multi-iteration tool-use turn as a single turn", async () => {
    // One real user message; the tool_result user messages are continuations
    // within the same turn, not new turns.
    mockDbMessages = withIds([
      userText("convert the voice memo"),
      assistantToolUse("tu_1"),
      toolResult("tu_1"),
      assistantToolUse("tu_2"),
      toolResult("tu_2"),
      assistantText("done"),
    ]);

    const conversation = makeConversation();
    await conversation.loadFromDb();

    expect(conversation.turnCount).toBe(1);
  });

  test("counts only real user turns when tool iterations are interleaved", async () => {
    mockDbMessages = withIds([
      userText("q1"),
      assistantToolUse("tu_1"),
      toolResult("tu_1"),
      assistantText("a1"),
      userText("q2"),
      assistantText("a2"),
    ]);

    const conversation = makeConversation();
    await conversation.loadFromDb();

    expect(conversation.turnCount).toBe(2);
  });

  test("empty history yields turnCount 0", async () => {
    mockDbMessages = [];

    const conversation = makeConversation();
    await conversation.loadFromDb();

    expect(conversation.turnCount).toBe(0);
  });
});

describe("loadFromDb tool-result truncation", () => {
  beforeEach(() => {
    nextMockMessageId = 1;
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
      createdAt: 1700000000000,
    };
  });

  test("oversized persisted tool_result is stubbed at load; full content lands on disk", async () => {
    // Result-time-exempt tools (web_fetch, file_read) persist full content;
    // the reload must restore the post-turn stubbed view the provider last saw.
    const fullContent = "F".repeat(THRESHOLD_CHARS + 2_000);
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "fetch it" }],
      },
      {
        id: "m2",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_wf",
            name: "web_fetch",
            input: { url: "https://example.com/a" },
          },
        ],
      },
      {
        id: "m3",
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_wf", content: fullContent },
        ],
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "read it" }],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    const block = messages[2].content[0];
    if (block.type !== "tool_result" || typeof block.content !== "string") {
      throw new Error("expected a string tool_result block");
    }
    expect(block.content).toContain(TRUNCATION_MARKER);
    expect(block.content.length).toBeLessThan(fullContent.length);

    // The stub names the on-disk file holding the full content.
    const pathMatch = block.content.match(
      /full result: (\S+) — use file_read to view/,
    );
    expect(pathMatch).not.toBeNull();
    expect(readFileSync(pathMatch![1], "utf-8")).toBe(fullContent);
  });

  test("already-stubbed persisted tool_result is left unchanged at load (idempotency)", async () => {
    const preStubbed =
      `head\n\n...(500 tokens omitted ${TRUNCATION_MARKER} /some/old/path.txt)\n\ntail`.padEnd(
        THRESHOLD_CHARS + 100,
        "z",
      );
    mockDbMessages = [
      {
        id: "m1",
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_old", name: "web_fetch", input: {} },
        ],
      },
      {
        id: "m2",
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_old", content: preStubbed },
        ],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    const block = messages[1].content[0];
    expect(
      block.type === "tool_result" && typeof block.content === "string"
        ? block.content
        : null,
    ).toBe(preStubbed);
  });
});

/**
 * A guardian card is written into the conversation the request came from by
 * the notification pairing layer, straight to the DB, while that
 * conversation's turn is parked awaiting the approval. On the next load it
 * lands between the parked turn's `tool_use` and its `tool_result`.
 *
 * The card is recognized by its own `ui_surface` id rather than a stored
 * marker, so rows written before this rule existed are dropped on the same
 * terms as new ones.
 */
describe("guardian card rows are not replayed as conversation history", () => {
  const baseConversation = {
    id: "conv-1",
    contextSummary: null,
    contextCompactedMessageCount: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalEstimatedCost: 0,
  };

  /** The parked turn: an approval-gated `tool_use` and the result it got. */
  const toolUseRow = {
    id: "m-use",
    role: "assistant",
    content: [
      { type: "text", text: "Running that now." },
      { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
    ],
  };
  const toolResultRow = {
    id: "m-result",
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "tu_1", content: "REAL RESULT" },
    ],
  };

  /** What `buildApprovalCardBlocks` persists: the surface, then its text. */
  function cardRow(surfaceId: string) {
    return {
      id: "m-card",
      role: "assistant",
      content: [
        {
          type: "ui_surface",
          surfaceId,
          surfaceType: "card",
          title: "Tool Approval",
          data: {},
          display: "inline",
        },
        { type: "text", text: "Tool Approval\nbash - requested by Alice" },
      ],
    };
  }

  function allBlocks(messages: Message[]) {
    return messages.flatMap((m) => m.content);
  }

  function toolResultsFor(messages: Message[], toolUseId: string) {
    return allBlocks(messages).filter(
      (b) => b.type === "tool_result" && b.tool_use_id === toolUseId,
    );
  }

  function serialized(value: unknown): string {
    return JSON.stringify(value);
  }

  beforeEach(() => {
    nextMockMessageId = 1;
    mockConversation = { ...baseConversation };
  });

  // Sensitivity check for the drop below: an ordinary assistant turn in the
  // same position still corrupts the pair. If the rule ever widened past
  // guardian cards, this test fails first and says so.
  test("an ordinary assistant turn between a tool_use and its result still corrupts it", async () => {
    mockDbMessages = [
      toolUseRow,
      {
        id: "m-card",
        role: "assistant",
        content: [{ type: "text", text: "Still working on it." }],
      },
      toolResultRow,
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(serialized(messages)).toContain("tool result missing from history");
    expect(serialized(messages)).toContain("[orphaned tool_result for tu_1]");
    expect(serialized(toolResultsFor(messages, "tu_1"))).not.toContain(
      "REAL RESULT",
    );
  });

  test("a guardian card is dropped and the real tool_result survives", async () => {
    mockDbMessages = [
      toolUseRow,
      cardRow("tool-approval-req-1"),
      toolResultRow,
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    // The pair is adjacent and intact: no stub, no downgrade, and exactly one
    // tool_result for tu_1 carrying the tool's own output.
    expect(serialized(messages)).not.toContain(
      "tool result missing from history",
    );
    expect(serialized(messages)).not.toContain("[orphaned tool_result");
    const results = toolResultsFor(messages, "tu_1");
    expect(results).toHaveLength(1);
    expect(results[0].type === "tool_result" && results[0].content).toBe(
      "REAL RESULT",
    );
    expect(serialized(messages)).not.toContain("Tool Approval");
    expect(messages).toHaveLength(2);
  });

  test("an access-request card is dropped on the same terms", async () => {
    mockDbMessages = [
      toolUseRow,
      cardRow("access-request-req-9"),
      toolResultRow,
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(serialized(messages)).not.toContain("[orphaned tool_result");
    expect(messages).toHaveLength(2);
  });

  test("a card as the tail row leaves history ending on a user message", async () => {
    // The prefill shape: the approval was delivered and the turn never
    // resumed, so the card is the last row. Replayed, it makes the history
    // end on an assistant turn, which extended-thinking models reject with
    // "does not support assistant message prefill".
    mockDbMessages = [toolUseRow, cardRow("tool-approval-req-1")];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages[messages.length - 1].role).toBe("user");
    // The tail is repair's fill for the still-unanswered tool_use, which is
    // correct here: the tool genuinely never ran.
    expect(toolResultsFor(messages, "tu_1")).toHaveLength(1);
  });

  test("a dropped card still restores its ui_surface for action routing", async () => {
    // Surface lifecycle and model context are different questions. The card is
    // absent from history, but its Approve/Reject buttons must keep routing
    // after a restart, which `findConversationBySurfaceId` resolves through
    // surfaceState rebuilt at load.
    mockDbMessages = [toolUseRow, cardRow("tool-approval-req-1")];

    const conversation = makeConversation();
    await conversation.loadFromDb();

    expect(serialized(conversation.getMessages())).not.toContain(
      "tool-approval-req-1",
    );
    expect(conversation.surfaceState.has("tool-approval-req-1")).toBe(true);
  });

  test("an assistant turn carrying a non-approval surface stays in history", async () => {
    // A wake card is unshifted onto a real turn's own content. Its surface id
    // uses a different prefix, and dropping that row would discard speech.
    mockDbMessages = [
      { id: "m-ask", role: "user", content: [{ type: "text", text: "hi" }] },
      {
        id: "m-wake",
        role: "assistant",
        content: [
          {
            type: "ui_surface",
            surfaceId: "wake-conv-1-1700000000",
            surfaceType: "card",
            title: "Conversation Woke",
            data: {},
            display: "inline",
          },
          { type: "text", text: "Picking this back up." },
        ],
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();

    expect(serialized(conversation.getMessages())).toContain(
      "Picking this back up.",
    );
  });
});

mock.module("../../providers/registry.js", () => ({
  getProvider: () => ({ name: "mock-provider" }),
  initializeProviders: async () => {},
}));
mock.module("../../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
}));
mock.module("../../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  updateConversationContextWindow: () => {},
  deleteMessageById: () => {},
  updateConversationTitle: () => {},
  updateConversationUsage: () => {},
  provenanceFromTrustContext: () => ({
    source: "user",
    trustContext: undefined,
  }),
  getConversationOriginInterface: () => null,
  getConversationOriginChannel: () => null,
  getMessages: () =>
    mockDbMessages.map((m) => ({
      ...m,
      content:
        typeof m.content === "string"
          ? resolveMessageContentBlocks(m.content)
          : m.content,
    })),
  getConversation: () => mockConversation,
  createConversation: () => ({ id: "conv-1" }),
  addMessage: async (
    _conversationId: string,
    role: string,
    content: unknown,
    options?: { metadata?: Record<string, unknown> },
  ) => {
    const metadata = options?.metadata;
    const id = `persisted-${nextMockMessageId++}`;
    mockDbMessages.push({
      id,
      role,
      content,
      metadata: metadata ? JSON.stringify(metadata) : null,
    });
    return { id };
  },
  setConversationOriginChannelIfUnset: () => {},
  setConversationOriginInterfaceIfUnset: () => {},
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));
mock.module("../../persistence/conversation-queries.js", () => ({
  listConversations: () => [],
}));
