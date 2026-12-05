import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

process.env.DISABLE_HTTP_AUTH = "true";

import { resetDbForTesting } from "./__tests__/db-test-helpers.js";
import {
  batchSetConversationPlacement,
  createConversation,
  updateConversationTitle,
} from "./persistence/conversation-crud.js";
import { getDb } from "./persistence/db-connection.js";
import { initializeDb } from "./persistence/db-init.js";
import { rawRun } from "./persistence/raw-query.js";
import { RuntimeHttpServer } from "./runtime/http-server.js";

await initializeDb();

const conversationSummarySchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  displayOrder: z.union([z.null(), z.number()]).optional(),
  isPinned: z.boolean().optional(),
  forkParent: z
    .looseObject({
      conversationId: z.string(),
      messageId: z.string(),
      title: z.string(),
    })
    .optional(),
});

describe("conversation lineage in HTTP reads", () => {
  let server: RuntimeHttpServer | null = null;

  beforeEach(async () => {
    await server?.stop();
    server = null;
    clearTables();
  });

  afterAll(async () => {
    await server?.stop();
    resetDbForTesting();
  });

  test("GET /v1/conversations returns forkParent for surviving parents", async () => {
    const { child, parent } = seedForkedConversation();
    await startServer();

    const response = await fetch(url("/conversations"));
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversations: z.array(conversationSummarySchema),
        hasMore: z.boolean(),
      })
      .parse(await response.json());
    const listedChild = body.conversations.find((item) => item.id === child.id);

    expect(listedChild).toMatchObject({
      id: child.id,
      title: child.title ?? "Untitled",
      forkParent: {
        conversationId: parent.id,
        messageId: "parent-msg-1",
        title: parent.title ?? "Untitled",
      },
    });
    expect(body.hasMore).toBe(false);
  });

  test("GET /v1/conversations/:id returns forkParent for surviving parents", async () => {
    const { child, parent } = seedForkedConversation();
    await startServer();

    const response = await fetch(url(`/conversations/${child.id}`));
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversation: conversationSummarySchema,
      })
      .parse(await response.json());

    expect(body.conversation).toMatchObject({
      id: child.id,
      title: child.title ?? "Untitled",
      forkParent: {
        conversationId: parent.id,
        messageId: "parent-msg-1",
        title: parent.title ?? "Untitled",
      },
    });
  });

  test("GET /v1/conversations/:id includes pin metadata when present", async () => {
    const conversation = createConversation("Pinned conversation");
    batchSetConversationPlacement([{ id: conversation.id, isPinned: true }]);
    await startServer();

    const response = await fetch(url(`/conversations/${conversation.id}`));
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversation: conversationSummarySchema,
      })
      .parse(await response.json());

    expect(body.conversation).toMatchObject({
      id: conversation.id,
      title: conversation.title ?? "Untitled",
      isPinned: true,
    });
  });

  test("GET /v1/conversations/:id resolves the parent's current title at read time", async () => {
    const { child, parent } = seedForkedConversation({
      parentTitle: "Original parent title",
    });
    updateConversationTitle(parent.id, "Renamed parent title", 0);
    await startServer();

    const response = await fetch(url(`/conversations/${child.id}`));
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversation: conversationSummarySchema,
      })
      .parse(await response.json());

    expect(body.conversation.forkParent).toEqual({
      conversationId: parent.id,
      messageId: "parent-msg-1",
      title: "Renamed parent title",
    });
  });

  test("deleted parents are omitted from list and detail responses", async () => {
    const { child, parent } = seedForkedConversation();
    rawRun(
      "test:deleteParent",
      "DELETE FROM conversations WHERE id = ?",
      parent.id,
    );
    await startServer();

    const listResponse = await fetch(url("/conversations"));
    expect(listResponse.status).toBe(200);
    const listBody = z
      .looseObject({
        conversations: z.array(conversationSummarySchema),
      })
      .parse(await listResponse.json());
    const listedChild = listBody.conversations.find(
      (item) => item.id === child.id,
    );
    expect(listedChild).toBeDefined();
    expect(listedChild?.forkParent).toBeUndefined();

    const detailResponse = await fetch(url(`/conversations/${child.id}`));
    expect(detailResponse.status).toBe(200);
    const detailBody = z
      .looseObject({
        conversation: conversationSummarySchema,
      })
      .parse(await detailResponse.json());
    expect(detailBody.conversation.forkParent).toBeUndefined();
  });

  function clearTables(): void {
    const db = getDb();
    db.run("DELETE FROM conversation_assistant_attention_state");
    db.run("DELETE FROM external_conversation_bindings");
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  }

  function seedForkedConversation(opts?: { parentTitle?: string }) {
    const parent = createConversation(
      opts?.parentTitle ?? "Parent conversation",
    );
    const child = createConversation("Forked conversation");

    rawRun(
      "test:setForkParent",
      `
        UPDATE conversations
        SET fork_parent_conversation_id = ?, fork_parent_message_id = ?
        WHERE id = ?
      `,
      parent.id,
      "parent-msg-1",
      child.id,
    );

    return { parent, child };
  }

  async function startServer(): Promise<void> {
    server = new RuntimeHttpServer({
      port: 0,
    });
    await server.start();
  }

  function url(pathname: string): string {
    if (!server) {
      throw new Error("server not started");
    }
    return `http://127.0.0.1:${server.actualPort}/v1${pathname}`;
  }
});
