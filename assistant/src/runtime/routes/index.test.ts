/**
 * Registration guard for the inference model/profile/call-site routes.
 *
 * A route module that exports ROUTES but is never spread into the aggregator
 * (`routes/index.ts`) compiles, unit-tests green, and is silently unreachable
 * over both HTTP and IPC. This test pins every inference operationId to the
 * aggregated array and to the IPC method mapping the CLI depends on.
 */
import { describe, expect, test } from "bun:test";
import { afterAll, beforeEach } from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "../../__tests__/db-test-helpers.js";
import { useCompletedMigrations } from "../../__tests__/helpers/completed-migrations.js";
import { routeDefinitionsToIpcMethods } from "../../ipc/routes/route-adapter.js";
import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { actorIdentityHeaders } from "../__tests__/runtime-ws-test-utils.js";
import { RuntimeHttpServer } from "../http-server.js";
import { ROUTES } from "./index.js";

const EXPECTED_OPERATION_IDS = [
  "inference_models_list",
  "inference_profiles_list",
  "inference_profiles_get",
  "inference_profiles_create",
  "inference_profiles_update",
  "inference_profiles_delete",
  "inference_callsites_list",
  "inference_callsites_get",
] as const;

useCompletedMigrations();

describe("inference route registration", () => {
  test("every inference operationId is registered in the aggregated ROUTES array", () => {
    const registered = new Set(ROUTES.map((r) => r.operationId));
    for (const operationId of EXPECTED_OPERATION_IDS) {
      expect(registered.has(operationId)).toBe(true);
    }
  });

  test("every inference operationId is exposed as an IPC method (CLI transport)", () => {
    const ipcMethods = new Set(
      routeDefinitionsToIpcMethods(ROUTES).map((r) => r.operationId),
    );
    for (const operationId of EXPECTED_OPERATION_IDS) {
      expect(ipcMethods.has(operationId)).toBe(true);
    }
  });
});

/** Look up a route's policy by endpoint+method via ROUTES. */
function routePolicy(endpoint: string, method?: string) {
  const route = ROUTES.find(
    (r) => r.endpoint === endpoint && (!method || r.method === method),
  );
  return route?.policy ?? null;
}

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
    console.log("PROBE-BODY:", await response.clone().text());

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

/**
 * Tests for the `source` discriminator on GET /v1/conversations.
 *
 * The conversation-list HTTP response must include the `source` field for
 * each conversation so the macOS sidebar (and other clients) can filter
 * and group conversations by their origin (e.g. user, auto-analysis).
 *
 * Covers:
 *   - Every listed conversation carries a `source` field.
 *   - Conversations created without an explicit source default to `"user"`.
 *   - Conversations seeded with a non-default source (e.g. `"auto-analysis"`)
 *     are returned with that value reflected verbatim.
 */

await initializeDb();

describe("GET /v1/conversations includes source discriminator", () => {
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

  test("returns source for every listed conversation", async () => {
    createConversation("First conversation");
    createConversation("Second conversation");
    await startServer();

    const response = await fetch(url("/conversations"), {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversations: z.array(
          z.looseObject({
            id: z.string(),
            title: z.string(),
            source: z.string(),
            conversationType: z.string(),
          }),
        ),
      })
      .parse(await response.json());
    expect(body.conversations.length).toBeGreaterThanOrEqual(2);
    for (const conversation of body.conversations) {
      expect(typeof conversation.source).toBe("string");
      expect(conversation.source.length).toBeGreaterThan(0);
    }
  });

  test('defaults source to "user" for conversations created without an explicit source', async () => {
    const created = createConversation("Default-source conversation");
    await startServer();

    const response = await fetch(url("/conversations"), {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversations: z.array(
          z.looseObject({
            id: z.string(),
            title: z.string(),
            source: z.string(),
            conversationType: z.string(),
          }),
        ),
      })
      .parse(await response.json());
    const listed = body.conversations.find((item) => item.id === created.id);
    expect(listed).toBeDefined();
    expect(listed?.source).toBe("user");
  });

  test('reflects a custom source (e.g. "auto-analysis") verbatim', async () => {
    const created = createConversation({
      title: "Auto-analysis conversation",
      source: "auto-analysis",
    });
    await startServer();

    const response = await fetch(url("/conversations"), {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversations: z.array(
          z.looseObject({
            id: z.string(),
            title: z.string(),
            source: z.string(),
            conversationType: z.string(),
          }),
        ),
      })
      .parse(await response.json());
    const listed = body.conversations.find((item) => item.id === created.id);
    expect(listed).toBeDefined();
    expect(listed?.source).toBe("auto-analysis");
  });

  function clearTables(): void {
    const db = getDb();
    db.run("DELETE FROM conversation_assistant_attention_state");
    db.run("DELETE FROM external_conversation_bindings");
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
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

describe("shared route table tags", () => {
  test("every route declares a non-empty tags array", () => {
    const untagged = ROUTES.filter(
      (r) => !Array.isArray(r.tags) || r.tags.length === 0,
    ).map((r) => `${r.method} ${r.endpoint} (${r.operationId})`);

    expect(untagged).toEqual([]);
  });
});
