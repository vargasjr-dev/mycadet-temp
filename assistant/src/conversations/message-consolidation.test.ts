import { describe, expect, test } from "bun:test";
import { beforeEach } from "bun:test";

import { z } from "zod";

import type {
  MessageRole,
  MessageRow,
} from "../persistence/conversation-crud.js";
import {
  addMessage,
  createConversation,
  getMessagesPaginated,
  PAGINATION_ROW_BUDGET,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { resolveMessageContentBlocks } from "../persistence/message-content-file.js";
import {
  consolidateMessageRows,
  findDisplayTurnEndIndex,
  isToolResultOnlyUserMessage,
  mergeConsecutiveAssistantMessages,
  mergeToolResultsIntoAssistantMessages,
} from "./message-consolidation.js";
import { isDisplayTurnStart } from "./message-consolidation.js";

const rowMetadata = JSON.stringify({ sentAt: 1735689600000 });

function makeMsg(
  role: MessageRole,
  content: string,
  overrides: Partial<MessageRow> = {},
): MessageRow {
  return {
    id: `msg-${Math.random().toString(36).slice(2, 10)}`,
    conversationId: "conv-1",
    role,
    content: resolveMessageContentBlocks(content),
    createdAt: Date.now(),
    clientMessageId: null,
    finalized: 1,
    metadata: null,
    ...overrides,
  };
}

describe("isToolResultOnlyUserMessage", () => {
  test("returns false for assistant rows", () => {
    expect(isToolResultOnlyUserMessage(makeMsg("assistant", "hello"))).toBe(
      false,
    );
  });

  test("returns false for plain user text (non-JSON content)", () => {
    expect(isToolResultOnlyUserMessage(makeMsg("user", "hello world"))).toBe(
      false,
    );
  });

  test("returns false when JSON content is not an array", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg("user", JSON.stringify({ type: "tool_result" })),
      ),
    ).toBe(false);
  });

  test("returns true for a single tool_result block", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg(
          "user",
          JSON.stringify([
            { type: "tool_result", tool_use_id: "abc", content: "ok" },
          ]),
        ),
      ),
    ).toBe(true);
  });

  test("returns true for a web_search_tool_result block", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg(
          "user",
          JSON.stringify([
            { type: "web_search_tool_result", tool_use_id: "abc" },
          ]),
        ),
      ),
    ).toBe(true);
  });

  test("returns true when tool_result is wrapped with system_notice blocks", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg(
          "user",
          JSON.stringify([
            { type: "tool_result", tool_use_id: "abc" },
            {
              type: "text",
              text: "<system_notice>info</system_notice>",
            },
          ]),
        ),
      ),
    ).toBe(true);
  });

  test("returns false when mixed with real user text", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg(
          "user",
          JSON.stringify([
            { type: "tool_result", tool_use_id: "abc" },
            { type: "text", text: "thanks!" },
          ]),
        ),
      ),
    ).toBe(false);
  });

  test("returns false when there are no tool_result blocks (system_notice alone)", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg(
          "user",
          JSON.stringify([
            {
              type: "text",
              text: "<system_notice>info</system_notice>",
            },
          ]),
        ),
      ),
    ).toBe(false);
  });

  test("returns false for malformed JSON content", () => {
    expect(isToolResultOnlyUserMessage(makeMsg("user", "{not json"))).toBe(
      false,
    );
  });

  test("returns false when array contains a non-object block", () => {
    expect(
      isToolResultOnlyUserMessage(
        makeMsg("user", JSON.stringify(["bare string"])),
      ),
    ).toBe(false);
  });
});

describe("findDisplayTurnEndIndex", () => {
  test("returns startIdx unchanged for negative index", () => {
    const messages = [makeMsg("user", "hi")];
    expect(findDisplayTurnEndIndex(messages, -1)).toBe(-1);
  });

  test("returns startIdx unchanged for out-of-range index", () => {
    const messages = [makeMsg("user", "hi")];
    expect(findDisplayTurnEndIndex(messages, 5)).toBe(5);
  });

  test("returns startIdx unchanged for non-assistant rows", () => {
    const messages = [makeMsg("user", "hi"), makeMsg("assistant", "back")];
    expect(findDisplayTurnEndIndex(messages, 0)).toBe(0);
  });

  test("returns startIdx for a lone assistant row at end of array", () => {
    const messages = [makeMsg("user", "hi"), makeMsg("assistant", "back")];
    expect(findDisplayTurnEndIndex(messages, 1)).toBe(1);
  });

  test("advances past consecutive assistant rows", () => {
    const messages = [
      makeMsg("user", "hi"),
      makeMsg("assistant", "step 1"),
      makeMsg("assistant", "step 2"),
      makeMsg("assistant", "step 3"),
      makeMsg("user", "next"),
    ];
    expect(findDisplayTurnEndIndex(messages, 1)).toBe(3);
  });

  test("advances across tool-result-only user rows between assistants", () => {
    const messages = [
      makeMsg("user", "lookup data"),
      makeMsg("assistant", "calling tool"),
      makeMsg(
        "user",
        JSON.stringify([
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
        ]),
      ),
      makeMsg("assistant", "here are the results"),
      makeMsg("user", "thanks"),
    ];
    expect(findDisplayTurnEndIndex(messages, 1)).toBe(3);
  });

  test("stops at a real-text user row even after tool-result-only rows", () => {
    const messages = [
      makeMsg("user", "first"),
      makeMsg("assistant", "tool call"),
      makeMsg(
        "user",
        JSON.stringify([{ type: "tool_result", tool_use_id: "t1" }]),
      ),
      makeMsg("assistant", "intermediate"),
      makeMsg("user", "real user follow-up"),
      makeMsg("assistant", "should not be included"),
    ];
    expect(findDisplayTurnEndIndex(messages, 1)).toBe(3);
  });

  test("handles assistant followed by tool-result-only user at end of array", () => {
    // No tail assistant follows — the suppressed user row still belongs to
    // the cluster (its tool_result content gets folded into the preceding
    // assistant by the read-path collapse).
    const messages = [
      makeMsg("user", "hi"),
      makeMsg("assistant", "tool call"),
      makeMsg(
        "user",
        JSON.stringify([{ type: "tool_result", tool_use_id: "t1" }]),
      ),
    ];
    expect(findDisplayTurnEndIndex(messages, 1)).toBe(2);
  });

  test("handles a long mixed cluster", () => {
    const messages = [
      makeMsg("user", "go"),
      makeMsg("assistant", "A"),
      makeMsg("assistant", "B"),
      makeMsg(
        "user",
        JSON.stringify([{ type: "tool_result", tool_use_id: "t1" }]),
      ),
      makeMsg("assistant", "C"),
      makeMsg(
        "user",
        JSON.stringify([
          { type: "tool_result", tool_use_id: "t2" },
          { type: "text", text: "<system_notice>x</system_notice>" },
        ]),
      ),
      makeMsg("assistant", "D"),
      makeMsg("user", "done"),
    ];
    expect(findDisplayTurnEndIndex(messages, 1)).toBe(6);
  });
});

describe("mergeToolResultsIntoAssistantMessages", () => {
  test("suppresses tool-result-only user rows and lifts blocks onto preceding assistant", () => {
    const messages = [
      makeMsg(
        "assistant",
        JSON.stringify([{ type: "tool_use", id: "t1", name: "x", input: {} }]),
      ),
      makeMsg(
        "user",
        JSON.stringify([
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
        ]),
      ),
    ];
    const merged = mergeToolResultsIntoAssistantMessages(messages);
    expect(merged).toHaveLength(1);
    expect(merged[0].role).toBe("assistant");
    const blocks: Array<{ type: string }> = merged[0].content;
    expect(blocks.map((b) => b.type)).toEqual(["tool_use", "tool_result"]);
  });

  test("keeps mixed user messages with their non-tool-result content", () => {
    const messages = [
      makeMsg(
        "assistant",
        JSON.stringify([{ type: "tool_use", id: "t1", name: "x", input: {} }]),
      ),
      makeMsg(
        "user",
        JSON.stringify([
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
          { type: "text", text: "thanks!" },
        ]),
      ),
    ];
    const merged = mergeToolResultsIntoAssistantMessages(messages);
    expect(merged).toHaveLength(2);
    expect(merged[1].role).toBe("user");
    const userBlocks: Array<{ type: string }> = merged[1].content;
    expect(userBlocks.map((b) => b.type)).toEqual(["text"]);
  });

  test.each([null, rowMetadata])(
    "preserves matching results across adjacent mixed user rows (metadata=%s)",
    (metadata) => {
      const calls = [
        { type: "tool_use", id: "tool-first", name: "test", input: {} },
        { type: "tool_use", id: "tool-second", name: "test", input: {} },
      ] as const;
      const firstResult = {
        type: "tool_result",
        tool_use_id: "tool-first",
        content: "first",
      } as const;
      const secondResult = {
        type: "tool_result",
        tool_use_id: "tool-second",
        content: "second",
      } as const;
      const userText = { type: "text", text: "Additional context" } as const;
      const rows = [
        makeMsg("assistant", JSON.stringify(calls), {
          id: "assistant-123",
          metadata,
        }),
        makeMsg("user", JSON.stringify([firstResult, userText]), {
          id: "user-mixed",
          metadata,
        }),
        makeMsg("user", JSON.stringify([secondResult]), {
          id: "user-result",
          metadata,
        }),
      ];
      const result = consolidateMessageRows(rows);
      expect(
        result.messages.map(({ id, content }) => ({ id, content })),
      ).toEqual([
        { id: "assistant-123", content: [...calls, firstResult, secondResult] },
        { id: "user-mixed", content: [userText] },
      ]);
      expect(result.mergedIdMap.get("assistant-123")).toEqual([
        "user-mixed",
        "user-result",
      ]);
    },
  );

  test("passes plain user text through unchanged", () => {
    const messages = [makeMsg("user", "hi"), makeMsg("assistant", "hello")];
    const merged = mergeToolResultsIntoAssistantMessages(messages);
    expect(merged).toHaveLength(2);
    expect(merged[0].content).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("mergeConsecutiveAssistantMessages", () => {
  test("collapses adjacent assistant rows onto the first row", () => {
    const a = makeMsg(
      "assistant",
      JSON.stringify([{ type: "text", text: "part 1" }]),
      { id: "anchor" },
    );
    const b = makeMsg(
      "assistant",
      JSON.stringify([{ type: "text", text: "part 2" }]),
      { id: "tail" },
    );
    const { messages, mergedIdMap } = mergeConsecutiveAssistantMessages([
      makeMsg("user", "hi"),
      a,
      b,
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[1].id).toBe("anchor");
    const blocks = z
      .array(z.looseObject({ text: z.string() }))
      .parse(messages[1].content);
    expect(blocks.map((blk) => blk.text)).toEqual(["part 1", "part 2"]);
    expect(mergedIdMap.get("anchor")).toEqual(["tail"]);
  });

  test("a row deleted on its channel never merges, in either direction", () => {
    // The deletion lives in the provider envelope, not in `messageKind`, and
    // a merged run keeps the anchor's metadata: folding would drop the
    // deletion or claim it over text the channel still shows.
    const deleted = makeMsg(
      "assistant",
      JSON.stringify([{ type: "text", text: "gone from Slack" }]),
      {
        id: "deleted",
        metadata: JSON.stringify({
          slackMeta: JSON.stringify({
            source: "slack",
            channelId: "C1",
            channelTs: "1725100000.000100",
            eventKind: "message",
            deletedAt: 1725100001000,
          }),
        }),
      },
    );
    const { messages, mergedIdMap } = mergeConsecutiveAssistantMessages([
      makeMsg("user", "hi"),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "A" }]), {
        id: "before",
      }),
      deleted,
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "B" }]), {
        id: "after",
      }),
    ]);
    expect(messages.map((m) => m.id)).toEqual([
      messages[0].id,
      "before",
      "deleted",
      "after",
    ]);
    expect(mergedIdMap.size).toBe(0);
  });

  test("leaves a single assistant row unchanged", () => {
    const messages = [
      makeMsg("user", "hi"),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "hello" }])),
    ];
    const { messages: result, mergedIdMap } =
      mergeConsecutiveAssistantMessages(messages);
    expect(result).toHaveLength(2);
    expect(mergedIdMap.size).toBe(0);
  });

  test("does not merge assistant rows separated by a real user row", () => {
    const messages = [
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "A" }])),
      makeMsg("user", "interrupt"),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "B" }])),
    ];
    const { messages: result } = mergeConsecutiveAssistantMessages(messages);
    expect(result).toHaveLength(3);
  });
});

test("a typed assistant event keeps its identity without a rendering flag", () => {
  const before = makeMsg("assistant", "before");
  const event = makeMsg("assistant", "event", {
    metadata: JSON.stringify({ messageKind: "future_event" }),
  });
  const after = makeMsg("assistant", "after");
  const rows = [before, event, after];
  expect(consolidateMessageRows(rows).messages).toEqual(rows);
  expect(isDisplayTurnStart(event, before)).toBe(true);
  expect(isDisplayTurnStart(after, event)).toBe(true);
  expect(findDisplayTurnEndIndex(rows, 0)).toBe(0);
  expect(findDisplayTurnEndIndex(rows, 1)).toBe(1);
});

test("ordinary tool blocks stay ordered within the assistant turn", () => {
  const call = {
    type: "tool_use",
    id: "call",
    name: "example",
    input: {},
  } as const;
  const result = {
    type: "tool_result",
    tool_use_id: "call",
    content: "ok",
  } as const;
  const rows = [
    makeMsg("assistant", "before"),
    makeMsg("assistant", JSON.stringify([call])),
    makeMsg("user", JSON.stringify([result])),
    makeMsg("assistant", "after"),
  ];
  const { messages } = consolidateMessageRows(rows);
  expect(messages).toHaveLength(1);
  expect(messages[0]?.content).toEqual([
    { type: "text", text: "before" },
    call,
    result,
    { type: "text", text: "after" },
  ]);
});

describe("system-card boundaries", () => {
  const cardMeta = JSON.stringify({ messageKind: "system_card" });

  test("a card never merges into the preceding assistant run", () => {
    const { messages } = mergeConsecutiveAssistantMessages([
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
      makeMsg(
        "assistant",
        JSON.stringify([{ type: "text", text: "**Conversation summarized**" }]),
        { metadata: cardMeta },
      ),
    ]);
    expect(messages).toHaveLength(2);
  });

  test("an assistant row never merges into a preceding card", () => {
    const { messages } = mergeConsecutiveAssistantMessages([
      makeMsg(
        "assistant",
        JSON.stringify([{ type: "text", text: "**Context Cleaned**" }]),
        { metadata: cardMeta },
      ),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
    ]);
    expect(messages).toHaveLength(2);
  });

  test("findDisplayTurnEndIndex treats a card as a single-row turn", () => {
    const rows = [
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "card" }]), {
        metadata: cardMeta,
      }),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
    ];
    expect(findDisplayTurnEndIndex(rows, 0)).toBe(0);
  });

  test("findDisplayTurnEndIndex stops an assistant run before a card", () => {
    const rows = [
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "card" }]), {
        metadata: cardMeta,
      }),
    ];
    expect(findDisplayTurnEndIndex(rows, 0)).toBe(0);
  });
});

describe("provider-error boundaries", () => {
  const errorMeta = JSON.stringify({
    messageKind: "provider_error",
    providerErrorCode: "PROVIDER_BILLING",
    providerErrorCategory: "credits_exhausted",
  });

  test("a provider-error row never merges into the preceding assistant run", () => {
    const { messages } = mergeConsecutiveAssistantMessages([
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
      makeMsg(
        "assistant",
        JSON.stringify([{ type: "text", text: "You're out of credits." }]),
        { metadata: errorMeta },
      ),
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.metadata).toBe(errorMeta);
  });

  test("an assistant row never merges into a preceding provider-error row", () => {
    const { messages } = mergeConsecutiveAssistantMessages([
      makeMsg(
        "assistant",
        JSON.stringify([{ type: "text", text: "You're out of credits." }]),
        { metadata: errorMeta },
      ),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.metadata).toBe(errorMeta);
  });

  test("findDisplayTurnEndIndex treats a provider-error row as a single-row turn", () => {
    const rows = [
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "error" }]), {
        metadata: errorMeta,
      }),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
    ];
    expect(findDisplayTurnEndIndex(rows, 0)).toBe(0);
  });

  test("findDisplayTurnEndIndex stops an assistant run before a provider-error row", () => {
    const rows = [
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "reply" }])),
      makeMsg("assistant", JSON.stringify([{ type: "text", text: "error" }]), {
        metadata: errorMeta,
      }),
    ];
    expect(findDisplayTurnEndIndex(rows, 0)).toBe(0);
  });
});

/**
 * Turn-based history pagination: `page=latest` counts display TURNS — a
 * user message through the end of its response run — not raw DB rows. The
 * load-bearing claim: a page always opens on whole turns, so a conversation
 * whose tail is one long agentic run still opens on complete turns instead
 * of N rows that the transcript folds into a single bubble.
 */

await initializeDb();

function resetTables(): void {
  getDb().run("DELETE FROM messages");
  getDb().run("DELETE FROM conversations");
}

async function seedRunConversation(): Promise<{ id: string }> {
  // Chronological rows, three display turns:
  //   T1: u1 → a1, tool-result user row, a2   (one agentic run, 4 rows)
  //   T2: u2 → a3                             (plain exchange, 2 rows)
  //   T3: u3 → a4, a5                         (short run, 3 rows)
  const conversation = createConversation("Turns");
  const script: Array<["user" | "assistant", string]> = [
    ["user", "u1"],
    ["assistant", "a1"],
    ["user", "tr1"],
    ["assistant", "a2"],
    ["user", "u2"],
    ["assistant", "a3"],
    ["user", "u3"],
    ["assistant", "a4"],
    ["assistant", "a5"],
  ];
  for (const [role, text] of script) {
    await addMessage(conversation.id, role, text, { skipIndexing: true });
  }
  return { id: conversation.id };
}

function textOf(rows: MessageRow[]): string[] {
  return rows.map(
    (row) =>
      row.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("") || `(${row.role} row)`,
  );
}

describe("turn-based getMessagesPaginated", () => {
  beforeEach(() => {
    resetTables();
  });

  test("limit counts turns and the page always opens on a turn start", async () => {
    const { id } = await seedRunConversation();

    const page = getMessagesPaginated(id, 2);
    // The newest 2 turns are T3 (u3, a4, a5) and T2 (u2, a3) — 5 rows, not
    // 2, and the first row is a real user message.
    expect(textOf(page.messages)).toEqual(["u2", "a3", "u3", "a4", "a5"]);
    expect(page.messages[0]!.role).toBe("user");
    expect(page.hasMore).toBe(true);
  });

  test("a page never ends mid-turn when the turn fits the budget", async () => {
    const { id } = await seedRunConversation();

    // limit=1 turn: the newest turn T3 in full, nothing from T2.
    const page = getMessagesPaginated(id, 1);
    expect(textOf(page.messages)).toEqual(["u3", "a4", "a5"]);
    expect(page.hasMore).toBe(true);
  });

  test("the whole conversation comes back when turns are fewer than the limit", async () => {
    const { id } = await seedRunConversation();

    const page = getMessagesPaginated(id, 50);
    expect(textOf(page.messages)).toHaveLength(9);
    expect(page.hasMore).toBe(false);
  });

  test("older pages continue from the kept page's oldest turn", async () => {
    const { id } = await seedRunConversation();
    const first = getMessagesPaginated(id, 2);
    expect(first.hasMore).toBe(true);

    const second = getMessagesPaginated(id, 2, first.messages[0]!.createdAt);
    // Everything older than u2 is T1 in full — the tool-result row included.
    expect(textOf(second.messages)).toEqual(["u1", "a1", "tr1", "a2"]);
    expect(second.messages[0]!.role).toBe("user");
    expect(second.hasMore).toBe(false);
  });

  test("the row budget trims to the oldest complete turn instead of a partial one", async () => {
    // Seeded from the real constant — no override seam. Turns are 3 rows
    // ([u{i}, a{i}a, a{i}b], newest turn first in text), and the walk stops
    // mid-turn at the budget: the page must trim to whole turns and leave
    // the partial oldest turn for the next older-page request.
    const budgetTurns = Math.floor(PAGINATION_ROW_BUDGET / 3);
    const totalTurns = budgetTurns + 2;
    const conversation = createConversation("Budget");
    for (let turn = totalTurns - 1; turn >= 0; turn -= 1) {
      for (const [role, text] of [
        ["user", `u${turn}`],
        ["assistant", `a${turn}a`],
        ["assistant", `a${turn}b`],
      ] as const) {
        await addMessage(conversation.id, role, text, { skipIndexing: true });
      }
    }

    // A limit far above the turn count, so the budget — not the turn limit —
    // is what stops the walk.
    const page = getMessagesPaginated(conversation.id, totalTurns * 3);
    expect(page.messages).toHaveLength(budgetTurns * 3);
    expect(page.hasMore).toBe(true);
    // The page opens exactly on a turn boundary: its oldest row is turn
    // budgetTurns-1's user start (the result is chronological).
    expect(textOf(page.messages)[0]).toBe(`u${budgetTurns - 1}`);

    // Anchoring the next request on the kept page's oldest row refetches the
    // trimmed partial turn plus the remaining older turns, with no overlap.
    const second = getMessagesPaginated(
      conversation.id,
      totalTurns * 3,
      page.messages[0]!.createdAt,
    );
    expect(textOf(second.messages)).toEqual([
      `u${budgetTurns + 1}`,
      `a${budgetTurns + 1}a`,
      `a${budgetTurns + 1}b`,
      `u${budgetTurns}`,
      `a${budgetTurns}a`,
      `a${budgetTurns}b`,
    ]);
    expect(second.hasMore).toBe(false);
  });

  test("limit is rows-free: a 3-row turn survives a limit of 2", async () => {
    const { id } = await seedRunConversation();

    // T3 spans three rows (u3, a4, a5) — a "2" cannot cut it mid-run: the
    // page holds T3 whole plus the older T2.
    const page = getMessagesPaginated(id, 2);
    expect(textOf(page.messages)).toEqual(["u2", "a3", "u3", "a4", "a5"]);
    expect(page.hasMore).toBe(true);
  });
});

describe("isDisplayTurnStart", () => {
  const row = (
    role: "user" | "assistant",
    content: MessageRow["content"],
    metadata: string | null = null,
  ): MessageRow => ({
    id: `${role}-${Math.random().toString(36).slice(2)}`,
    conversationId: "c",
    role,
    content,
    createdAt: 0,
    metadata,
    clientMessageId: null,
    finalized: 1,
  });

  test("a tool-result-only user row never opens a turn", () => {
    const toolResult = row("user", [
      { type: "tool_result", tool_use_id: "t1", content: "ok" },
    ]);
    expect(isDisplayTurnStart(toolResult, undefined)).toBe(false);
  });

  test("a run row after a completed standalone card opens the next turn", () => {
    const card = row(
      "assistant",
      [{ type: "text", text: "x" }],
      JSON.stringify({ messageKind: "system_card" }),
    );
    const runRow = row("assistant", [{ type: "text", text: "y" }]);
    // The standalone card closes its own single-row turn; the run row after
    // it opens the next turn.
    expect(isDisplayTurnStart(runRow, card)).toBe(true);
    // A run row continuing another run row does not.
    expect(isDisplayTurnStart(runRow, runRow)).toBe(false);
    // A run row following a real user message belongs to that user's turn.
    const user = row("user", [{ type: "text", text: "hi" }]);
    expect(isDisplayTurnStart(runRow, user)).toBe(false);
  });
});
