import { describe, expect, test } from "bun:test";

import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { getDb } from "../persistence/db-connection.js";
import { conversations } from "../persistence/schema/conversations.js";
import { readActiveConversations } from "./active-conversations.js";

useWorkspaceDatabase();

describe("readActiveConversations", () => {
  test("returns processing conversations, longest-running first", () => {
    getDb()
      .insert(conversations)
      .values([
        {
          id: "conv-new",
          title: "Newer turn",
          originChannel: "slack",
          originInterface: "web",
          processingStartedAt: 2_000,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "conv-old",
          title: "Memory consolidation",
          processingStartedAt: 1_000,
          createdAt: 1,
          updatedAt: 1,
        },
        { id: "conv-idle", title: "Finished turn", createdAt: 1, updatedAt: 1 },
      ])
      .run();

    expect(readActiveConversations()).toEqual([
      {
        conversationId: "conv-old",
        title: "Memory consolidation",
        originChannel: null,
        originInterface: null,
        processingStartedAt: 1_000,
      },
      {
        conversationId: "conv-new",
        title: "Newer turn",
        originChannel: "slack",
        originInterface: "web",
        processingStartedAt: 2_000,
      },
    ]);
  });

  test("truncates long titles", () => {
    getDb()
      .insert(conversations)
      .values({
        id: "conv-long",
        title: "x".repeat(500),
        processingStartedAt: 1_000,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const active = readActiveConversations();
    expect(active![0].title).toHaveLength(80);
  });

  test("returns null when nothing is processing", () => {
    expect(readActiveConversations()).toBeNull();
  });
});
