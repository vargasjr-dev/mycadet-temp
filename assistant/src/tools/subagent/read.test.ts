import { describe, expect, mock, test } from "bun:test";

import {
  beyondCapOtherParent,
  beyondCapParent,
  findTool,
  injectSubagent,
  liveToolStats,
  makeContext,
  queuedFollowUpTurn,
  REHYDRATION_CAP,
  seedBeyondCap,
} from "../../__tests__/helpers/subagent-tools.js";
import { resolveMessageContentBlocks } from "../../persistence/message-content-file.js";
import { getSubagentManager } from "../../subagent/manager.js";
import { SUBAGENT_READ_STILL_PROCESSING } from "../../subagent/types.js";
import { executeSubagentRead } from "./read.js";

// Mock conversation-crud before importing tool executors that depend on it.
let mockGetMessages: (
  conversationId: string,
) => Array<{ role: string; content: unknown }> | null = () => null;
mock.module("../../persistence/conversation-crud.js", () => ({
  getMessages: (conversationId: string) => mockGetMessages(conversationId),
}));

test("read tool has correct definition", () => {
  const def = findTool("subagent_read");
  expect(def).toBeDefined();
  expect(def.input_schema.required).toEqual([]);
  expect(def.input_schema.properties.label).toBeDefined();
  expect(def.input_schema.properties.last_n.type).toBe("integer");
  expect(def.description).toContain("NOT a file reader");
  expect(def.description).toContain("file_read");
});

test("read returns error when missing subagent_id", async () => {
  const result = await executeSubagentRead({}, makeContext("sess-1"));
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

test("read returns error for unknown subagent_id", async () => {
  const result = await executeSubagentRead(
    { subagent_id: "nonexistent-id" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("No subagent found");
});

describe("Subagent tool ownership validation", () => {
  const ownerConversation = "owner-sess";
  const otherConversation = "other-sess";
  const subagentId = "owned-sub-1";

  const manager = getSubagentManager();
  injectSubagent(manager, subagentId, ownerConversation);

  test("read rejects non-owner conversation", async () => {
    const result = await executeSubagentRead(
      { subagent_id: subagentId },
      makeContext(otherConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No subagent found");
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

  test("subagent_read with label on completed subagent returns output", async () => {
    // Inject a completed subagent for the read test.
    const readSubId = "label-read-sub-1";
    injectSubagent(manager, readSubId, parentConversation, "completed", {
      config: {
        id: readSubId,
        parentConversationId: parentConversation,
        label: "Read task",
        objective: "read something",
      },
    });

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${readSubId}`) {
        return null;
      }
      return [
        {
          role: "assistant",
          content: [{ type: "text", text: "Research findings here" }],
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { label: "Read task" },
        makeContext(parentConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Research findings here");
    } finally {
      mockGetMessages = () => null;
    }
  });
});

test("read rejects a non-string label but passes malformed last_n through", async () => {
  const bad = await executeSubagentRead(
    { label: 42 },
    makeContext("sess-schema"),
  );
  expect(bad.isError).toBe(true);
  expect(bad.content).toContain('Invalid input for tool "subagent_read"');

  // last_n is loose passthrough — a malformed value is ignored, so the call
  // reaches the bespoke "required" check instead of failing validation.
  const passthrough = await executeSubagentRead(
    { last_n: "five" },
    makeContext("sess-schema"),
  );
  expect(passthrough.isError).toBe(true);
  expect(passthrough.content).toContain("required");
});

describe("Subagent tools past the startup rehydration bound", () => {
  const manager = seedBeyondCap();
  test("read returns the transcript for a subagent past the bound", async () => {
    mockGetMessages = (convId: string) => {
      if (convId !== "conv-reused-cap-new") {
        return null;
      }
      return [
        {
          role: "assistant",
          content: [{ type: "text", text: "Output from beyond the bound" }],
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: "reused-cap-new" },
        makeContext(beyondCapParent),
      );
      expect(result.isError).toBe(false);
      // The counters live with the in-memory entry, which the bound dropped, so
      // the footer says unavailable rather than reporting zero tool calls.
      expect(result.content).toBe(
        "Output from beyond the bound\n\n[stats: unavailable (tool counters are not retained for this subagent)]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read reports unavailable for a subagent the rehydration DID load", async () => {
    // This entry is inside the rehydration bound, so the restart put it back
    // in the manager, but its counters died with the process that ran it, and
    // no rehydrated entry can ever have them. Manager membership is therefore
    // not the signal; `rehydrated` is.
    const filler = `cap-filler-${REHYDRATION_CAP - 1}`;
    expect(manager.getState(filler)).toBeDefined();

    mockGetMessages = (convId: string) =>
      convId === `conv-${filler}`
        ? [
            {
              role: "assistant",
              content: [
                { type: "text", text: "Output from before the restart" },
              ],
            },
          ]
        : null;

    try {
      const result = await executeSubagentRead(
        { subagent_id: filler },
        makeContext(beyondCapParent),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe(
        "Output from before the restart\n\n[stats: unavailable (tool counters are not retained for this subagent)]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read still rejects another conversation asking for it", async () => {
    mockGetMessages = () => [
      { role: "assistant", content: [{ type: "text", text: "leaked" }] },
    ];

    try {
      const result = await executeSubagentRead(
        { subagent_id: "reused-cap-new" },
        makeContext(beyondCapOtherParent),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("No subagent found");
      expect(result.content).not.toContain("leaked");
    } finally {
      mockGetMessages = () => null;
    }
  });
});

// ── Read tool behavior ──────────────────────────────────────────────

describe("Subagent read tool", () => {
  const ownerConversation = "read-owner-sess";

  test("read returns wait message for non-terminal subagent", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-running-1";
    injectSubagent(manager, subagentId, ownerConversation, "running");

    const result = await executeSubagentRead(
      { subagent_id: subagentId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("still running");
    expect(result.content).toContain("Do not poll");
    expect(result.content).toContain(
      "you will be notified automatically when it completes",
    );
    // A deferred run is announced with a read pointer rather than an inlined
    // result, so the wait message must not promise the result itself.
    expect(result.content).not.toContain("including its result");
  });

  test("read returns wait message for pending subagent", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-pending-1";
    injectSubagent(manager, subagentId, ownerConversation, "pending");

    const result = await executeSubagentRead(
      { subagent_id: subagentId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("still pending");
  });

  test("read extracts text from JSON array content blocks", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-json-array-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "user", content: "Do the thing" },
        {
          role: "assistant",
          content: [{ type: "text", text: "Here is the result" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "And more details" }],
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Here is the result");
      expect(result.content).toContain("And more details");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read handles plain text content", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-plain-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        {
          role: "assistant",
          content: resolveMessageContentBlocks("Plain text response"),
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Plain text response");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read handles string JSON content", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-str-json-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        {
          role: "assistant",
          content: resolveMessageContentBlocks(
            JSON.stringify("A JSON string value"),
          ),
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("A JSON string value");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read skips non-text content blocks", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-skip-blocks-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tool-1", name: "bash", input: {} },
            { type: "text", text: "Actual output" },
          ],
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Actual output");
      expect(result.content).not.toContain("tool_use");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read returns no-output message when only user/tool messages exist", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-no-output-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "user", content: "Do something" },
        { role: "tool", content: "tool result" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("no text output");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read returns error when no messages in DB", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-empty-db-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = () => [];

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("No messages found");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read returns error when getMessages returns null", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-null-db-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = () => null;

    const result = await executeSubagentRead(
      { subagent_id: subagentId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No messages found");
  });

  test("read works for failed subagent (terminal state)", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-failed-1";
    injectSubagent(manager, subagentId, ownerConversation, "failed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        {
          role: "assistant",
          content: [{ type: "text", text: "Partial output before failure" }],
        },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Partial output before failure");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read works for aborted subagent (terminal state)", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-aborted-1";
    injectSubagent(manager, subagentId, ownerConversation, "aborted");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [{ role: "assistant", content: "Output before abort" }];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Output before abort");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n: 1 returns only the last message", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First message" },
        { role: "assistant", content: "Second message" },
        { role: "assistant", content: "Third message" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId, last_n: 1 },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Third message");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n: 2 returns last 2 messages joined", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-2";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First message" },
        { role: "assistant", content: "Second message" },
        { role: "assistant", content: "Third message" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId, last_n: 2 },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Second message\n\nThird message");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n omitted returns all messages", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-omit";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First message" },
        { role: "assistant", content: "Second message" },
        { role: "assistant", content: "Third message" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe(
        "First message\n\nSecond message\n\nThird message",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n larger than available returns all messages", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-large";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First message" },
        { role: "assistant", content: "Second message" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId, last_n: 100 },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("First message\n\nSecond message");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read concatenates multiple assistant messages", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-multi-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First response" },
        { role: "user", content: "Follow up question" },
        { role: "assistant", content: "Second response" },
        { role: "assistant", content: "Third response" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("First response");
      expect(result.content).toContain("Second response");
      expect(result.content).toContain("Third response");
      // Messages are joined with double newline
      expect(result.content).toBe(
        "First response\n\nSecond response\n\nThird response",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n: 1 returns only the last message", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First response" },
        { role: "user", content: "Follow up" },
        { role: "assistant", content: "Second response" },
        { role: "assistant", content: "Third response" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId, last_n: 1 },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Third response");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n: 2 returns last two messages", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-2";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First response" },
        { role: "user", content: "Follow up" },
        { role: "assistant", content: "Second response" },
        { role: "assistant", content: "Third response" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId, last_n: 2 },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Second response\n\nThird response");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read without last_n returns all messages", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-no-last-n-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First response" },
        { role: "assistant", content: "Second response" },
        { role: "assistant", content: "Third response" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe(
        "First response\n\nSecond response\n\nThird response",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("read with last_n larger than available messages returns all", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-last-n-big-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed");

    mockGetMessages = (convId: string) => {
      if (convId !== `conv-${subagentId}`) {
        return null;
      }
      return [
        { role: "assistant", content: "First response" },
        { role: "assistant", content: "Second response" },
      ];
    };

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId, last_n: 100 },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("First response\n\nSecond response");
    } finally {
      mockGetMessages = () => null;
    }
  });
});

// ── Read stats footer (machine truth envelope) ──────────────────────

describe("Subagent read stats footer", () => {
  const ownerConversation = "read-stats-owner";

  function stubOutput(subagentId: string, text: string) {
    mockGetMessages = (convId: string) =>
      convId === `conv-${subagentId}`
        ? [{ role: "assistant", content: [{ type: "text", text }] }]
        : null;
  }

  test("reports what the subagent actually ran alongside its output", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-stats-1";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 5, succeeded: 4, filesWritten: 2 },
    });
    stubOutput(subagentId, "Refactored the parser.");

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe(
        "Refactored the parser.\n\n[stats: 5 tool calls, 4 succeeded, files written via file_write/file_edit: 2]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("a zero-call subagent's output carries the unverified warning", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-stats-zero";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 0, succeeded: 0, filesWritten: 0 },
    });
    stubOutput(subagentId, "I ran the tests and they all passed.");

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.content).toContain("I ran the tests and they all passed.");
      expect(result.content).toContain(
        "[stats: no tools were used by this subagent; treat any claims of executed work as unverified]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("the footer also lands on a subagent that produced no text", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-stats-silent";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 3, succeeded: 3, filesWritten: 1 },
    });
    mockGetMessages = () => [{ role: "user", content: "go" }];

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.content).toContain("no text output");
      expect(result.content).toContain(
        "[stats: 3 tool calls, 3 succeeded, files written via file_write/file_edit: 1]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("a live subagent that never recorded a run claims nothing", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-stats-none";
    injectSubagent(manager, subagentId, ownerConversation, "aborted");
    stubOutput(subagentId, "Partial output.");

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      // No harvest ever happened, so there is nothing measured to report, and
      // nothing was lost either, so it must not claim the counters are gone.
      expect(result.content).toBe("Partial output.");
      expect(result.content).not.toContain("[stats:");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("a follow-up turn's tool calls land in the footer, not just the run's", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-stats-queued";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 2, succeeded: 2, filesWritten: 0 },
    });
    // Guidance queued during the run drains after the run harvested, into the
    // same retained conversation, so the counters keep moving past that
    // reading. The read has to look again rather than quote the harvest.
    const live = liveToolStats(manager, subagentId);
    live.calls += 3;
    live.succeeded += 2;
    live.filesWritten.add("/queued-turn.md");
    stubOutput(subagentId, "Applied the follow-up guidance.");

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.content).toBe(
        "Applied the follow-up guidance.\n\n[stats: 5 tool calls, 4 succeeded, files written via file_write/file_edit: 1]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("a subagent rebuilt from its row reports its counters unavailable", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-stats-rehydrated";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      rehydrated: true,
    });
    stubOutput(subagentId, "Output from before the restart.");

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      // Being in the manager is not evidence of a live run: this entry was
      // rebuilt from the durable row, which carries no counters at all.
      expect(manager.getState(subagentId)).toBeDefined();
      expect(result.content).toBe(
        "Output from before the restart.\n\n[stats: unavailable (tool counters are not retained for this subagent)]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });
});

// ── Reads against a queued follow-up turn ───────────────────────────

describe("Subagent read while a queued follow-up turn is still in flight", () => {
  const ownerConversation = "read-queued-owner";

  function stubOutput(subagentId: string, texts: () => string[]) {
    mockGetMessages = (convId: string) =>
      convId === `conv-${subagentId}`
        ? texts().map((text) => ({
            role: "assistant",
            content: [{ type: "text", text }],
          }))
        : null;
  }

  test("waits for the queued turn rather than answering from the run before it", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-queued-settles";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 2, succeeded: 2, filesWritten: 0 },
    });
    const drain = queuedFollowUpTurn(manager, subagentId);
    const live = liveToolStats(manager, subagentId);
    let followUpLanded = false;
    stubOutput(subagentId, () =>
      followUpLanded
        ? ["Initial run output.", "Applied the follow-up guidance."]
        : ["Initial run output."],
    );

    // The drain picks the message up, runs the turn, and only then does the
    // transcript and the counters cover it.
    setTimeout(() => {
      drain.queueDepth = 0;
      drain.processing = true;
    }, 10);
    setTimeout(() => {
      live.calls += 3;
      live.succeeded += 3;
      live.filesWritten.add("/follow-up.md");
      followUpLanded = true;
      drain.processing = false;
    }, 30);

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.content).toBe(
        "Initial run output.\n\nApplied the follow-up guidance.\n\n" +
          "[stats: 5 tool calls, 5 succeeded, files written via file_write/file_edit: 1]",
      );
      expect(result.content).not.toContain("still processing");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("a queue the drain has taken but not yet started is not read as finished", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-queued-dispatch-gap";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 1, succeeded: 1, filesWritten: 0 },
    });
    const drain = queuedFollowUpTurn(manager, subagentId);
    let followUpLanded = false;
    stubOutput(subagentId, () =>
      followUpLanded ? ["Guidance applied."] : ["Initial run output."],
    );

    // The gap between the drain shifting the message off the queue and the
    // turn taking the processing lock: nothing is queued and nothing is
    // running, yet the turn is on its way.
    drain.queueDepth = 0;
    drain.processing = false;
    setTimeout(() => {
      drain.processing = true;
    }, 15);
    setTimeout(() => {
      followUpLanded = true;
      drain.processing = false;
    }, 40);

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.content).toContain("Guidance applied.");
      expect(result.content).not.toContain("Initial run output.");
    } finally {
      mockGetMessages = () => null;
    }
  });

  test("a turn still running at the deadline is reported as unfinished, not as the result", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-queued-still-running";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 2, succeeded: 2, filesWritten: 1 },
    });
    const drain = queuedFollowUpTurn(manager, subagentId);
    // The guidance turn outlives the read's patience, as a real one does.
    drain.queueDepth = 0;
    drain.processing = true;
    stubOutput(subagentId, () => ["Initial run output."]);

    try {
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(result.isError).toBe(false);
      // What there is so far, said to be what there is so far: the counts
      // are an interim reading and the parent is told to come back.
      expect(result.content).toBe(
        "Initial run output.\n\n" +
          `${SUBAGENT_READ_STILL_PROCESSING}\n\n` +
          "[stats: 2 tool calls, 2 succeeded, files written via file_write/file_edit: 1]",
      );
    } finally {
      drain.processing = false;
      mockGetMessages = () => null;
    }
  }, 15_000);

  test("a subagent that had nothing queued is read without waiting", async () => {
    const manager = getSubagentManager();
    const subagentId = "read-queued-none";
    injectSubagent(manager, subagentId, ownerConversation, "completed", {
      stats: { calls: 1, succeeded: 1, filesWritten: 0 },
    });
    stubOutput(subagentId, () => ["Ran to completion."]);

    try {
      const startedAt = Date.now();
      const result = await executeSubagentRead(
        { subagent_id: subagentId },
        makeContext(ownerConversation),
      );
      expect(Date.now() - startedAt).toBeLessThan(500);
      expect(result.content).toBe(
        "Ran to completion.\n\n[stats: 1 tool call, 1 succeeded, files written via file_write/file_edit: 0]",
      );
    } finally {
      mockGetMessages = () => null;
    }
  });
});

// ── Read tool misuse redirects ──────────────────────────────────────

describe("Subagent read tool misuse", () => {
  for (const key of ["path", "file", "filename"]) {
    test(`read redirects a "${key}" param to file_read`, async () => {
      const result = await executeSubagentRead(
        { [key]: "/tmp/notes.md" },
        makeContext("misuse-sess"),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("it does not read files");
      expect(result.content).toContain("Use file_read for files");
      expect(result.content).toContain("Pass subagent_id or label here");
    });
  }

  for (const key of ["subagentId", "agent_id"]) {
    test(`read names "${key}" as an unknown parameter`, async () => {
      const result = await executeSubagentRead(
        { [key]: "some-id" },
        makeContext("misuse-sess"),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toBe(
        "Unknown parameter. Use subagent_id (snake_case) or label.",
      );
    });
  }

  test("a file-reader key wins over the misnamed-id message", async () => {
    const result = await executeSubagentRead(
      { path: "/tmp/notes.md", subagentId: "some-id" },
      makeContext("misuse-sess"),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("it does not read files");
  });

  test("a correctly named read is untouched by the misuse checks", async () => {
    const manager = getSubagentManager();
    const subagentId = "misuse-untouched-1";
    injectSubagent(manager, subagentId, "misuse-sess", "running");

    const result = await executeSubagentRead(
      { subagent_id: subagentId },
      makeContext("misuse-sess"),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("still running");
  });
});
