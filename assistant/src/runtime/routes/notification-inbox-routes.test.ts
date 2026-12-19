import assert from "node:assert/strict";
/**
 * Unit tests for the `/v1/notifications/inbox` HTTP route handlers.
 *
 * These tests drive the handler functions directly (bypassing the
 * router) so they exercise the handler logic — validation, filtering,
 * and 404 vs 500 distinction — without needing a live HTTP server.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import {
  type FeedItem,
  FeedItemSchema,
  NotificationInboxResponseSchema,
} from "../../api/responses/notification-inbox.js";
import { getDb, getSqlite, resetDb } from "../../persistence/db-connection.js";
import { migrateNotificationInbox } from "../../persistence/migrations/392-notification-inbox.js";
import {
  setBroadcastOverrideForTesting,
  setHubPublishOverrideForTesting,
} from "../assistant-event-hub.js";

// ─── Module mocks ──────────────────────────────────────────────────────────
// Stub the assistantEventHub so the feed writer's SSE publish does not
// reach into the real hub (which can pull in platform services we
// don't want to boot in a unit test).
const publishSpy = mock<(event: unknown) => Promise<void>>(async () => {});
setBroadcastOverrideForTesting(() => {});
setHubPublishOverrideForTesting(publishSpy);

// Stub conversation CRUD so we don't spin up a real sqlite DB.
const createdConversations: Array<{ id: string; title?: string | null }> = [];
const addedMessages: Array<{
  conversationId: string;
  role: string;
  content: string;
}> = [];
let createConversationShouldThrow = false;

const realConversationCrud =
  await import("../../persistence/conversation-crud.js");
mock.module("../../persistence/conversation-crud.js", () => ({
  ...realConversationCrud,
  createConversation: (opts: unknown) => {
    if (createConversationShouldThrow) {
      throw new Error("synthetic createConversation failure");
    }
    const title =
      typeof opts === "string"
        ? opts
        : (z
            .looseObject({ title: z.string().optional() })
            .optional()
            .parse(opts)?.title ?? null);
    const id = `conv-${createdConversations.length + 1}`;
    const conv = { id, title };
    createdConversations.push(conv);
    return conv;
  },
  addMessage: async (conversationId: string, role: string, content: string) => {
    addedMessages.push({ conversationId, role, content });
    return { id: `msg-${addedMessages.length}` };
  },
  // Stub the message reader surface transitively required by other
  // modules that route through conversation-crud. The notification-inbox route
  // paths don't consult it directly, but Bun's ESM mock needs the named
  // export to exist so transitive `import { getMessages }` resolves.
  getMessages: () => [],
  getMessagesPaginated: () => ({ messages: [], hasMore: false }),
  getMessageById: () => null,
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));

// Dynamic imports so module mocks are wired before evaluation.
const {
  handleBulkSetFeedItemStatus: _handleBulkSetFeedItemStatus,
  handleGetNotificationInbox,
  handleListNotificationInbox,
  handlePatchFeedItem: _handlePatchFeedItem,
  handlePostFeedAction: _handlePostFeedAction,
  ROUTES,
} = await import("./notification-inbox-routes.js");
const { RouteError } = await import("./errors.js");
const { appendFeedItem, getLegacyInboxPath } =
  await import("../../notifications/inbox-store.js");

/**
 * Compatibility wrappers: translate old handler call signatures
 * (Request, ...args) into the new RouteHandlerArgs pattern and wrap
 * the result in a Response-like object so existing test assertions
 * (res.status / res.json()) keep working.
 */
function fakeResponse(body: Record<string, unknown>, status = 200) {
  return { status, json: async () => body };
}

async function handlePatchFeedItem(req: Request, itemId: string) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fakeResponse({ error: "Invalid JSON body" }, 400);
  }
  try {
    const result = await _handlePatchFeedItem({
      pathParams: { id: itemId },
      body: body,
    });
    return fakeResponse(result);
  } catch (err) {
    if (err instanceof RouteError) {
      return fakeResponse({ error: err.message }, err.statusCode);
    }
    throw err;
  }
}

async function handlePostFeedAction(
  _req: Request,
  itemId: string,
  actionId: string,
) {
  try {
    const result = await _handlePostFeedAction({
      pathParams: { id: itemId, actionId },
    });
    return fakeResponse(result);
  } catch (err) {
    if (err instanceof RouteError) {
      return fakeResponse({ error: err.message }, err.statusCode);
    }
    throw err;
  }
}

function notificationInboxRouteDefinitions() {
  return ROUTES;
}

// ─── Fixtures ──────────────────────────────────────────────────────────────

function makeItem(overrides: Partial<FeedItem> & { id: string }): FeedItem {
  return {
    type: "notification",
    priority: 50,
    title: "Test",
    summary: "Test summary",
    timestamp: "2026-04-14T12:00:00.000Z",
    status: "new",
    createdAt: "2026-04-14T12:00:00.000Z",
    ...overrides,
  };
}

function writeFeedFile(items: FeedItem[]): void {
  const path = getLegacyInboxPath();
  mkdirSync(join(workspaceDir, "data"), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      {
        version: 2,
        updatedAt: "2026-04-14T12:00:00.000Z",
        items,
      },
      null,
      2,
    ),
    "utf-8",
  );
}

let workspaceDir: string;
let origWorkspaceDir: string | undefined;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "cadet-hfr-"));
  origWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
  resetDb();
  migrateNotificationInbox(getDb());
  publishSpy.mockClear();
  createdConversations.length = 0;
  addedMessages.length = 0;
  createConversationShouldThrow = false;
});

afterEach(() => {
  resetDb();
  if (origWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = origWorkspaceDir;
  }
  try {
    rmSync(workspaceDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

// ─── Route registration ────────────────────────────────────────────────────

describe("notificationInboxRouteDefinitions", () => {
  test("registers GET /v1/notifications/inbox, PATCH /v1/notifications/inbox/:id, POST /v1/notifications/inbox/mark-all, and POST /v1/notifications/inbox/:id/actions/:actionId", () => {
    const routes = notificationInboxRouteDefinitions();
    const endpoints = routes.map((r) => `${r.method} ${r.endpoint}`);
    expect(endpoints).toContain("GET notifications/inbox");
    for (const route of routes.filter((r) =>
      r.endpoint.startsWith("notifications/inbox"),
    )) {
      const alias = routes.find(
        (r) =>
          r.operationId ===
          route.operationId.replace("notification_inbox", "home_feed"),
      );
      expect(alias?.handler).toBe(route.handler);
      expect(alias?.policy).toEqual(route.policy);
      expect(alias?.endpoint).toBe(
        route.endpoint.replace("notifications/inbox", "home/feed"),
      );
    }
    expect(endpoints).toContain("PATCH notifications/inbox/:id");
    expect(endpoints).toContain("POST notifications/inbox/mark-all");
    expect(endpoints).toContain(
      "POST notifications/inbox/:id/actions/:actionId",
    );
  });
});

// ─── handleGetNotificationInbox ─────────────────────────────────────────────────────

describe("handleGetNotificationInbox", () => {
  test("returns the feed without page content", () => {
    writeFeedFile([makeItem({ id: "a" }), makeItem({ id: "b" })]);
    const body = NotificationInboxResponseSchema.strict().parse(
      handleGetNotificationInbox(),
    );
    const ids = body.items.map((i) => i.id).sort();
    expect(ids).toEqual(["a", "b"]);
  });
});

// ─── handlePatchFeedItem ───────────────────────────────────────────────────

describe("handlePatchFeedItem", () => {
  test("200 with updated item when id exists", async () => {
    await appendFeedItem(makeItem({ id: "p1", status: "new" }));

    const res = await handlePatchFeedItem(
      new Request("http://localhost/v1/notifications/inbox/p1", {
        method: "PATCH",
        body: JSON.stringify({ status: "seen" }),
      }),
      "p1",
    );
    expect(res.status).toBe(200);
    const body = FeedItemSchema.parse(await res.json());
    expect(body.id).toBe("p1");
    expect(body.status).toBe("seen");
  });

  test("404 when id does not exist", async () => {
    const res = await handlePatchFeedItem(
      new Request("http://localhost/v1/notifications/inbox/missing", {
        method: "PATCH",
        body: JSON.stringify({ status: "seen" }),
      }),
      "missing",
    );
    expect(res.status).toBe(404);
  });

  test("400 on invalid status value", async () => {
    await appendFeedItem(makeItem({ id: "p2", status: "new" }));

    const res = await handlePatchFeedItem(
      new Request("http://localhost/v1/notifications/inbox/p2", {
        method: "PATCH",
        body: JSON.stringify({ status: "bogus" }),
      }),
      "p2",
    );
    expect(res.status).toBe(400);
  });

  test("400 on missing status field", async () => {
    await appendFeedItem(makeItem({ id: "p3", status: "new" }));

    const res = await handlePatchFeedItem(
      new Request("http://localhost/v1/notifications/inbox/p3", {
        method: "PATCH",
        body: JSON.stringify({}),
      }),
      "p3",
    );
    expect(res.status).toBe(400);
  });

  test("400 on invalid JSON body", async () => {
    await appendFeedItem(makeItem({ id: "p4", status: "new" }));

    const res = await handlePatchFeedItem(
      new Request("http://localhost/v1/notifications/inbox/p4", {
        method: "PATCH",
        body: "not json",
      }),
      "p4",
    );
    expect(res.status).toBe(400);
  });
});

// ─── handlePostFeedAction ──────────────────────────────────────────────────

describe("handlePostFeedAction", () => {
  test("creates a conversation pre-seeded with the action prompt", async () => {
    writeFeedFile([
      makeItem({
        id: "item-1",
        actions: [
          {
            id: "reply",
            label: "Reply",
            prompt: "Draft a reply to this email",
          },
        ],
      }),
    ]);

    const res = await handlePostFeedAction(
      new Request(
        "http://localhost/v1/notifications/inbox/item-1/actions/reply",
        {
          method: "POST",
        },
      ),
      "item-1",
      "reply",
    );
    expect(res.status).toBe(200);
    const body = z
      .looseObject({ conversationId: z.string() })
      .parse(await res.json());
    expect(body.conversationId).toBe("conv-1");

    expect(createdConversations).toHaveLength(1);
    expect(createdConversations[0]!.title).toBe("Reply");

    expect(addedMessages).toHaveLength(1);
    expect(addedMessages[0]!.role).toBe("user");
    expect(addedMessages[0]!.conversationId).toBe("conv-1");
    const content = z
      .array(z.looseObject({ type: z.string(), text: z.string() }))
      .parse(JSON.parse(addedMessages[0]!.content));
    expect(content[0]!.text).toBe("Draft a reply to this email");
  });

  test("404 when the item does not exist", async () => {
    const res = await handlePostFeedAction(
      new Request(
        "http://localhost/v1/notifications/inbox/nope/actions/reply",
        {
          method: "POST",
        },
      ),
      "nope",
      "reply",
    );
    expect(res.status).toBe(404);
    expect(createdConversations).toHaveLength(0);
  });

  test("404 when the action id is unknown on a real item", async () => {
    writeFeedFile([
      makeItem({
        id: "item-2",
        actions: [{ id: "reply", label: "Reply", prompt: "hi" }],
      }),
    ]);

    const res = await handlePostFeedAction(
      new Request(
        "http://localhost/v1/notifications/inbox/item-2/actions/archive",
        {
          method: "POST",
        },
      ),
      "item-2",
      "archive",
    );
    expect(res.status).toBe(404);
    expect(createdConversations).toHaveLength(0);
  });

  test("500 when createConversation throws", async () => {
    writeFeedFile([
      makeItem({
        id: "item-3",
        actions: [{ id: "reply", label: "Reply", prompt: "hi" }],
      }),
    ]);
    createConversationShouldThrow = true;

    const res = await handlePostFeedAction(
      new Request(
        "http://localhost/v1/notifications/inbox/item-3/actions/reply",
        {
          method: "POST",
        },
      ),
      "item-3",
      "reply",
    );
    expect(res.status).toBe(500);
  });
});

// ─── handleListNotificationInbox ────────────────────────────────────────────────────

describe("handleListNotificationInbox", () => {
  test("excludes dismissed items by default", () => {
    writeFeedFile([
      makeItem({ id: "a", status: "new" }),
      makeItem({ id: "b", status: "seen" }),
      makeItem({ id: "c", status: "acted_on" }),
      makeItem({ id: "d", status: "dismissed" }),
    ]);

    const result = handleListNotificationInbox({ body: {} });
    expect(result.items.map((i) => i.id).sort()).toEqual(["a", "b", "c"]);
    expect(result.total).toBe(3);
    expect(result.hasMore).toBe(false);
  });

  test("includeDismissed: true returns dismissed items too", () => {
    writeFeedFile([
      makeItem({ id: "a", status: "new" }),
      makeItem({ id: "d", status: "dismissed" }),
    ]);

    const result = handleListNotificationInbox({
      body: { includeDismissed: true },
    });
    expect(result.items.map((i) => i.id).sort()).toEqual(["a", "d"]);
  });

  test("statuses filter overrides the dismissed-default exclusion", () => {
    writeFeedFile([
      makeItem({ id: "a", status: "new" }),
      makeItem({ id: "b", status: "seen" }),
      makeItem({ id: "d", status: "dismissed" }),
    ]);

    const result = handleListNotificationInbox({
      body: { statuses: ["dismissed"] },
    });
    expect(result.items.map((i) => i.id)).toEqual(["d"]);
  });

  test("urgencies filter narrows by urgency and excludes items missing urgency", () => {
    writeFeedFile([
      makeItem({ id: "a", urgency: "high" }),
      makeItem({ id: "b", urgency: "low" }),
      makeItem({ id: "c" }),
    ]);

    const result = handleListNotificationInbox({
      body: { urgencies: ["high"] },
    });
    expect(result.items.map((i) => i.id)).toEqual(["a"]);
  });

  test("categories filter narrows by category", () => {
    writeFeedFile([
      makeItem({ id: "a", category: "email" }),
      makeItem({ id: "b", category: "background" }),
    ]);

    const result = handleListNotificationInbox({
      body: { categories: ["email"] },
    });
    expect(result.items.map((i) => i.id)).toEqual(["a"]);
  });

  test("conversationId filter narrows by conversation", () => {
    writeFeedFile([
      makeItem({ id: "a", conversationId: "conv-1" }),
      makeItem({ id: "b", conversationId: "conv-2" }),
      makeItem({ id: "c" }),
    ]);

    const result = handleListNotificationInbox({
      body: { conversationId: "conv-1" },
    });
    expect(result.items.map((i) => i.id)).toEqual(["a"]);
  });

  test("fromAssistant: true returns only assistant-emitted items", () => {
    writeFeedFile([
      makeItem({ id: "a", fromAssistant: true }),
      makeItem({ id: "b", fromAssistant: false }),
      makeItem({ id: "c" }),
    ]);

    const result = handleListNotificationInbox({
      body: { fromAssistant: true },
    });
    expect(result.items.map((i) => i.id)).toEqual(["a"]);
  });

  test("noteworthy: true returns only noteworthy items", () => {
    writeFeedFile([
      makeItem({ id: "a", noteworthy: true }),
      makeItem({ id: "b" }),
    ]);

    const result = handleListNotificationInbox({
      body: { noteworthy: true },
    });
    expect(result.items.map((i) => i.id)).toEqual(["a"]);
  });

  test("before filter is strict (createdAt < before)", () => {
    writeFeedFile([
      makeItem({ id: "old", createdAt: "2026-05-01T00:00:00.000Z" }),
      makeItem({ id: "edge", createdAt: "2026-05-15T00:00:00.000Z" }),
      makeItem({ id: "new", createdAt: "2026-05-20T00:00:00.000Z" }),
    ]);

    const result = handleListNotificationInbox({
      body: { before: "2026-05-15T00:00:00.000Z" },
    });
    expect(result.items.map((i) => i.id)).toEqual(["old"]);
  });

  test("after filter is strict (createdAt > after)", () => {
    writeFeedFile([
      makeItem({ id: "old", createdAt: "2026-05-01T00:00:00.000Z" }),
      makeItem({ id: "edge", createdAt: "2026-05-15T00:00:00.000Z" }),
      makeItem({ id: "new", createdAt: "2026-05-20T00:00:00.000Z" }),
    ]);

    const result = handleListNotificationInbox({
      body: { after: "2026-05-15T00:00:00.000Z" },
    });
    expect(result.items.map((i) => i.id)).toEqual(["new"]);
  });

  test("limit and offset paginate; hasMore reflects remaining items", () => {
    writeFeedFile(
      Array.from({ length: 25 }, (_, i) =>
        makeItem({
          id: `i${String(i).padStart(2, "0")}`,
          // distinct priorities so the file's sort is stable + deterministic
          priority: 100 - i,
        }),
      ),
    );

    const page1 = handleListNotificationInbox({
      body: { limit: 10, offset: 0 },
    });
    expect(page1.items).toHaveLength(10);
    expect(page1.total).toBe(25);
    expect(page1.returned).toBe(10);
    expect(page1.hasMore).toBe(true);

    const page3 = handleListNotificationInbox({
      body: { limit: 10, offset: 20 },
    });
    expect(page3.items).toHaveLength(5);
    expect(page3.hasMore).toBe(false);
  });

  test("invalid before timestamp throws 400", () => {
    writeFeedFile([]);
    let caught: unknown;
    try {
      handleListNotificationInbox({ body: { before: "not-a-date" } });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof RouteError, "Expected a route error");
    expect(caught.statusCode).toBe(400);
  });

  test("invalid filter shape throws 400", () => {
    writeFeedFile([]);
    let caught: unknown;
    try {
      handleListNotificationInbox({ body: { urgencies: ["extreme"] } });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof RouteError, "Expected a route error");
    expect(caught.statusCode).toBe(400);
  });

  test("expired items are excluded (matches readNotificationInbox TTL behavior)", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    writeFeedFile([
      makeItem({ id: "alive" }),
      makeItem({ id: "dead", expiresAt: past }),
    ]);

    const result = handleListNotificationInbox({ body: {} });
    expect(result.items.map((i) => i.id)).toEqual(["alive"]);
  });
});

// ─── handleBulkSetFeedItemStatus ───────────────────────────────────────────

describe("handleBulkSetFeedItemStatus", () => {
  test("200 with count and updatedAt when items are flipped", async () => {
    await appendFeedItem(makeItem({ id: "n1", status: "new" }));
    await appendFeedItem(
      makeItem({
        id: "n2",
        status: "new",
        createdAt: "2026-04-14T12:00:01.000Z",
      }),
    );
    await appendFeedItem(
      makeItem({
        id: "s1",
        status: "seen",
        createdAt: "2026-04-14T12:00:02.000Z",
      }),
    );

    const result = await _handleBulkSetFeedItemStatus({
      body: { from: ["new"], to: "seen" },
    });

    expect(result.updatedCount).toBe(2);
    expect(typeof result.updatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(result.updatedAt))).toBe(false);
  });

  test("200 with updatedCount 0 when nothing matches", async () => {
    await appendFeedItem(makeItem({ id: "s1", status: "seen" }));
    await appendFeedItem(
      makeItem({
        id: "s2",
        status: "seen",
        createdAt: "2026-04-14T12:00:01.000Z",
      }),
    );

    const result = await _handleBulkSetFeedItemStatus({
      body: { from: ["new"], to: "seen" },
    });

    expect(result.updatedCount).toBe(0);
  });

  test("ids scope limits update to specified items only", async () => {
    await appendFeedItem(makeItem({ id: "n1", status: "new" }));
    await appendFeedItem(
      makeItem({
        id: "n2",
        status: "new",
        createdAt: "2026-04-14T12:00:01.000Z",
      }),
    );

    const result = await _handleBulkSetFeedItemStatus({
      body: { from: ["new"], to: "seen", ids: ["n1"] },
    });

    expect(result.updatedCount).toBe(1);
  });

  test("400 on empty from array", async () => {
    let caught: unknown;
    try {
      await _handleBulkSetFeedItemStatus({
        body: { from: [], to: "seen" },
      });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof RouteError, "Expected a route error");
    expect(caught.statusCode).toBe(400);
  });

  test("400 on invalid to value", async () => {
    let caught: unknown;
    try {
      await _handleBulkSetFeedItemStatus({
        body: { from: ["new"], to: "bogus" },
      });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof RouteError, "Expected a route error");
    expect(caught.statusCode).toBe(400);
  });

  test("400 on missing body fields", async () => {
    let caught: unknown;
    try {
      await _handleBulkSetFeedItemStatus({
        body: { from: ["new"] },
      });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof RouteError, "Expected a route error");
    expect(caught.statusCode).toBe(400);
  });

  test("500 when the underlying write fails", async () => {
    await appendFeedItem(makeItem({ id: "n1", status: "new" }));
    getSqlite().exec("PRAGMA query_only=ON");
    let caught: unknown;
    try {
      await _handleBulkSetFeedItemStatus({
        body: { from: ["new"], to: "seen" },
      });
    } catch (err) {
      caught = err;
    }
    assert(caught instanceof RouteError, "Expected a route error");
    expect(caught.statusCode).toBe(500);
  });
});
