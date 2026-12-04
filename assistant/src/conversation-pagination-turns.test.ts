/**
 * Turn-based history pagination: `page=latest` counts display TURNS — a
 * user message through the end of its response run — not raw DB rows. The
 * load-bearing claim: a page always opens on whole turns, so a conversation
 * whose tail is one long agentic run still opens on complete turns instead
 * of N rows that the transcript folds into a single bubble.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { isDisplayTurnStart } from "./conversations/message-consolidation.js";
import type { MessageRow } from "./persistence/conversation-crud.js";
import {
  addMessage,
  createConversation,
  getMessagesPaginated,
  PAGINATION_ROW_BUDGET,
} from "./persistence/conversation-crud.js";
import { getDb } from "./persistence/db-connection.js";
import { initializeDb } from "./persistence/db-init.js";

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
