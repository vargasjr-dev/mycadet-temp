import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import {
  addMessage,
  createConversation,
} from "./persistence/conversation-crud.js";
import { getDb } from "./persistence/db-connection.js";
import { initializeDb } from "./persistence/db-init.js";
import { ROUTES } from "./runtime/routes/index.js";

/** Look up a route's policy by endpoint+method via ROUTES. */
function routePolicy(endpoint: string, method?: string) {
  const route = ROUTES.find(
    (r) => r.endpoint === endpoint && (!method || r.method === method),
  );
  return route?.policy ?? null;
}
import { resetDbForTesting } from "./__tests__/db-test-helpers.js";
import { RuntimeHttpServer } from "./runtime/http-server.js";

await initializeDb();

const AUTH_HEADERS = {
  "x-cadet-subject": "actor:self:fork-route-test",
  "x-cadet-principal-type": "actor",
  "x-cadet-scope-profile": "actor_client_v1",
};

const READ_ONLY_HEADERS = {
  "x-cadet-subject": "actor:self:fork-route-read-only",
  "x-cadet-principal-type": "actor",
  "x-cadet-scope-profile": "ui_page_v1",
};

describe("POST /v1/conversations/fork", () => {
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

  test("returns the same conversation summary shape as GET /v1/conversations/:id", async () => {
    const source = createConversation("Roadmap draft");
    await addMessage(source.id, "user", "Message 1", {
      skipIndexing: true,
    });
    const branchPoint = await addMessage(source.id, "assistant", "Message 2", {
      skipIndexing: true,
    });
    await addMessage(source.id, "user", "Message 3", {
      skipIndexing: true,
    });

    await startServer();

    const forkResponse = await fetch(url("/conversations/fork"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationId: source.id,
        throughMessageId: branchPoint.id,
      }),
    });

    expect(forkResponse.status).toBe(200);
    const forkBody = z
      .looseObject({
        conversation: z.looseObject({
          id: z.string(),
          title: z.string(),
          createdAt: z.number(),
          updatedAt: z.number(),
          conversationType: z.string(),
          source: z.string(),
          forkParent: z
            .looseObject({
              conversationId: z.string(),
              messageId: z.string(),
              title: z.string(),
            })
            .optional(),
        }),
      })
      .parse(await forkResponse.json());

    expect(forkBody.conversation).toMatchObject({
      title: "Roadmap draft (Fork)",
      conversationType: "standard",
      source: "user",
      forkParent: {
        conversationId: source.id,
        messageId: branchPoint.id,
        title: "Roadmap draft",
      },
    });

    const detailResponse = await fetch(
      url(`/conversations/${forkBody.conversation.id}`),
      { headers: AUTH_HEADERS },
    );
    expect(detailResponse.status).toBe(200);
    const detailBody = z
      .looseObject({
        conversation: z.looseObject({
          id: z.string(),
          title: z.string(),
          createdAt: z.number(),
          updatedAt: z.number(),
          conversationType: z.string(),
          source: z.string(),
          forkParent: z
            .looseObject({
              conversationId: z.string(),
              messageId: z.string(),
              title: z.string(),
            })
            .optional(),
        }),
      })
      .parse(await detailResponse.json());

    expect(forkBody).toEqual(detailBody);
  });

  test("rejects empty source conversations", async () => {
    const source = createConversation("Empty source");

    await startServer();

    const response = await fetch(url("/conversations/fork"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({ conversationId: source.id }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: `Conversation ${source.id} has no persisted messages to fork`,
      },
    });
  });

  test("returns NOT_FOUND when the source conversation does not exist", async () => {
    await startServer();

    const response = await fetch(url("/conversations/fork"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({ conversationId: "missing-conversation" }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Conversation missing-conversation not found",
      },
    });
  });

  test("rejects nonexistent and cross-conversation branch point message IDs", async () => {
    const source = createConversation("Source");
    await addMessage(source.id, "user", "Source message", {
      skipIndexing: true,
    });
    const otherConversation = createConversation("Other");
    const otherMessage = await addMessage(
      otherConversation.id,
      "assistant",
      "Other message",
      { skipIndexing: true },
    );

    await startServer();

    const missingMessageResponse = await fetch(url("/conversations/fork"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationId: source.id,
        throughMessageId: "missing-message-id",
      }),
    });

    expect(missingMessageResponse.status).toBe(404);
    expect(await missingMessageResponse.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: `Message missing-message-id does not belong to conversation ${source.id}`,
      },
    });

    const crossConversationResponse = await fetch(url("/conversations/fork"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationId: source.id,
        throughMessageId: otherMessage.id,
      }),
    });

    expect(crossConversationResponse.status).toBe(404);
    expect(await crossConversationResponse.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: `Message ${otherMessage.id} does not belong to conversation ${source.id}`,
      },
    });
  });

  test("requires chat.write scope", async () => {
    const source = createConversation("Auth gated");

    await startServer();

    const response = await fetch(url("/conversations/fork"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...READ_ONLY_HEADERS },
      body: JSON.stringify({ conversationId: source.id }),
    });

    expect(routePolicy("conversations/fork")).toEqual({
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ["actor", "svc_gateway", "svc_daemon", "local"],
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Missing required scope: chat.write",
      },
    });
  });

  async function startServer(): Promise<void> {
    server = new RuntimeHttpServer({ port: 0 });
    await server.start();
  }

  function clearTables(): void {
    const db = getDb();
    db.run("DELETE FROM conversation_assistant_attention_state");
    db.run("DELETE FROM external_conversation_bindings");
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  }

  function url(pathname: string): string {
    if (!server) {
      throw new Error("server not started");
    }
    return `http://127.0.0.1:${server.actualPort}/v1${pathname}`;
  }
});
