/**
 * Tests for inference-profile route handlers.
 *
 * Exercises:
 *  - PUT /v1/conversations/:id/inference-profile (extended with ttlSeconds/sessionId)
 *  - POST /v1/conversations/inference-profile-session (inference_profile_open)
 *  - GET  /v1/conversations/inference-profile-sessions (inference_profile_list)
 *  - POST /v1/conversations/inference-profile-session/close (inference_profile_close)
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { useCompletedMigrations } from "../../__tests__/helpers/completed-migrations.js";
import { actorIdentityHeaders } from "../__tests__/runtime-ws-test-utils.js";
import * as syncEvents from "../sync/resource-sync-events.js";

// Stub the event hub to avoid spinning up real SSE infrastructure.
setBroadcastOverrideForTesting(() => {});
setHubPublishOverrideForTesting(() => {});

// The REAL secure-keys module pinned to a live memory backend; seeded
// connections get their declared credential path seeded (see
// seedKeyedConnection) so pinning still counts them as credentialed.
import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";

const secureKeys = useMemorySecureKeyMap();

import { eq } from "drizzle-orm";
import { z } from "zod";

import { resetDbForTesting } from "../../__tests__/db-test-helpers.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import {
  addMessage,
  createConversation,
  getConversation,
} from "../../persistence/conversation-crud.js";
import { setConversationEnabledPlugins } from "../../persistence/conversation-crud.js";
import { setConversationInferenceProfile } from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import {
  getLogsSqlite,
  getMemorySqlite,
  getSqlite,
} from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { conversations } from "../../persistence/schema/conversations.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import { cronJobs } from "../../persistence/schema/infrastructure.js";
import {
  createSchedule,
  getSchedule,
  upsertDeclaredSchedule,
} from "../../schedule/schedule-store.js";
import { requestRuntime } from "../__tests__/runtime-request.js";
import {
  setBroadcastOverrideForTesting,
  setHubPublishOverrideForTesting,
} from "../assistant-event-hub.js";
import { enforcePolicy } from "../auth/route-policy.js";
import type { AuthContext, Scope } from "../auth/types.js";
import { buildConversationDetailResponse } from "../services/conversation-serializer.js";
import {
  createConversationResponseSchema,
  ROUTES as CONVERSATION_MANAGEMENT_ROUTES,
  ROUTES,
} from "./conversation-management-routes.js";
import { BadRequestError } from "./errors.js";
import { NotFoundError } from "./errors.js";
import {
  closeInferenceProfileSessionResponseSchema,
  listInferenceProfileSessionsResponseSchema,
  ROUTES as INFERENCE_PROFILE_SESSION_ROUTES,
} from "./inference-profile-session-routes.js";
import { inferenceProfileSessionResponseSchema } from "./inference-profile-session-schema.js";
import type { RouteDefinition } from "./types.js";

// ---------------------------------------------------------------------------
// DB bootstrap
// ---------------------------------------------------------------------------

await initializeDb();

// ---------------------------------------------------------------------------
// Config fixture — the handler validates profile names against
// `llm.profiles`, so seed at least one workspace profile. `profileSession`
// keeps its schema default (`maxTtlSeconds: 43200`).
// ---------------------------------------------------------------------------

/**
 * A credentialed connection for `provider`. Pinning a profile to a
 * conversation is refused when the profile provably cannot dispatch, so a
 * profile is only a valid pin target with a connection behind it.
 */
function seedKeyedConnection(provider: string): void {
  const credential = `credential/${provider}/api_key`;
  secureKeys.set(credential, "test-key");
  const now = Date.now();
  getDb()
    .insert(providerConnections)
    .values({
      name: `${provider}-personal`,
      provider,
      auth: JSON.stringify({
        type: "api_key",
        credential,
      }),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
}

function seedProfiles(profiles: Record<string, unknown>): void {
  seedKeyedConnection("anthropic");
  setConfig("llm", { profiles });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findHandler(routes: RouteDefinition[], operationId: string) {
  const route = routes.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

const createHandler = findHandler(
  CONVERSATION_MANAGEMENT_ROUTES,
  "createConversation",
);
const putHandler = findHandler(
  CONVERSATION_MANAGEMENT_ROUTES,
  "setConversationInferenceProfile",
);
const openHandler = findHandler(
  INFERENCE_PROFILE_SESSION_ROUTES,
  "inference_profile_open",
);
const listHandler = findHandler(
  INFERENCE_PROFILE_SESSION_ROUTES,
  "inference_profile_list",
);
const closeHandler = findHandler(
  INFERENCE_PROFILE_SESSION_ROUTES,
  "inference_profile_close",
);

function clearConversations(): void {
  getDb().delete(conversations).run();
}

function seedConversation(id: string, scheduleJobId?: string): void {
  const now = Date.now();
  getDb()
    .insert(conversations)
    .values({
      id,
      title: "Test conversation",
      createdAt: now,
      updatedAt: now,
      source: "test",
      conversationType: "standard",
      scheduleJobId,
    })
    .run();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

useCompletedMigrations();

describe("POST /v1/conversations (createConversation)", () => {
  beforeEach(() => {
    clearConversations();
  });

  function readConversation(id: string) {
    return getDb()
      .select({
        title: conversations.title,
        isAutoTitle: conversations.isAutoTitle,
        conversationType: conversations.conversationType,
      })
      .from(conversations)
      .where(eq(conversations.id, id))
      .get();
  }

  test("with a title → persists it as a user-set title (isAutoTitle = 0)", async () => {
    const result = createConversationResponseSchema.parse(
      await createHandler({
        body: {
          conversationType: "standard",
          title: "Setting up your check-in",
        },
      }),
    );

    expect(result.created).toBe(true);
    const row = readConversation(result.id);
    expect(row?.title).toBe("Setting up your check-in");
    // isAutoTitle = 0 keeps the async LLM titler from overwriting it.
    expect(row?.isAutoTitle).toBe(0);
  });

  test("blank title falls back to the replaceable 'New Conversation' placeholder", async () => {
    const result = createConversationResponseSchema.parse(
      await createHandler({
        body: { conversationType: "standard", title: "   " },
      }),
    );

    expect(result.created).toBe(true);
    const row = readConversation(result.id);
    expect(row?.title).toBe("New Conversation");
    // Default auto-title flag (1) leaves it replaceable by the auto-titler.
    expect(row?.isAutoTitle).toBe(1);
  });

  test("no title → 'New Conversation' placeholder", async () => {
    const result = createConversationResponseSchema.parse(
      await createHandler({
        body: { conversationType: "standard" },
      }),
    );

    expect(result.created).toBe(true);
    const row = readConversation(result.id);
    expect(row?.title).toBe("New Conversation");
    expect(row?.isAutoTitle).toBe(1);
  });

  test("non-string title → BadRequestError (not a 500), no row created", () => {
    // The shared route adapter doesn't runtime-validate the body, so the
    // handler must reject a malformed title before `.trim()` throws.
    expect(() =>
      createHandler({ body: { conversationType: "standard", title: 123 } }),
    ).toThrow(/title must be a string/);
    expect(getDb().select().from(conversations).all()).toHaveLength(0);
  });

  test("conversationType: background → persists a background row and echoes it back", async () => {
    const result = createConversationResponseSchema.parse(
      await createHandler({
        body: {
          conversationType: "background",
          title: "Updating personality",
        },
      }),
    );

    expect(result.created).toBe(true);
    expect(result.conversationType).toBe("background");
    const row = readConversation(result.id);
    expect(row?.conversationType).toBe("background");
    // An explicit title stays user-set on a background row too.
    expect(row?.title).toBe("Updating personality");
    expect(row?.isAutoTitle).toBe(0);
  });

  test("omitted conversationType still creates a standard row", async () => {
    const result = createConversationResponseSchema.parse(
      await createHandler({
        body: { title: "Visible thread" },
      }),
    );

    expect(result.conversationType).toBe("standard");
    expect(readConversation(result.id)?.conversationType).toBe("standard");
  });

  test("explicit conversationType: null behaves exactly like an omitted one", async () => {
    const result = createConversationResponseSchema.parse(
      await createHandler({
        body: { conversationType: null, title: "Visible thread" },
      }),
    );

    expect(result.conversationType).toBe("standard");
    expect(readConversation(result.id)?.conversationType).toBe("standard");
  });

  test.each(["scheduled", "nonsense"])(
    "conversationType: %p → BadRequestError, no row created",
    (conversationType) => {
      expect(() => createHandler({ body: { conversationType } })).toThrow(
        /conversationType must be one of standard, background/,
      );
      expect(getDb().select().from(conversations).all()).toHaveLength(0);
    },
  );
});

describe("PUT /v1/conversations/:id/inference-profile", () => {
  beforeEach(() => {
    clearConversations();
    seedProfiles({
      fast: { provider: "anthropic", model: "model-a" },
      slow: { provider: "anthropic", model: "model-b" },
    });
  });

  // The resolver skips a profile carrying no provider and model, so pinning
  // one would leave the conversation running something other than what was
  // chosen. The pin is refused rather than silently honoured.
  test("PUT rejects a profile that cannot dispatch", async () => {
    seedProfiles({ "half-made": { provider: "anthropic" } });
    const convId = crypto.randomUUID();
    seedConversation(convId);
    await expect(
      putHandler({
        pathParams: { id: convId },
        body: { profile: "half-made", ttlSeconds: 600 },
      }),
    ).rejects.toThrow(/provider and a model/);
  });

  test("PUT with ttlSeconds=600 → response includes sessionId (UUID), expiresAt, ttlSeconds=600", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    const result = inferenceProfileSessionResponseSchema.parse(
      await putHandler({
        pathParams: { id: convId },
        body: { profile: "fast", ttlSeconds: 600 },
      }),
    );

    expect(result.conversationId).toBe(convId);
    expect(result.profile).toBe("fast");
    expect(result.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.expiresAt).toBeGreaterThan(Date.now());
    expect(result.ttlSeconds).toBe(600);
    expect(result.replaced).toBeNull();
  });

  test("PUT without ttlSeconds → sessionId=null, expiresAt=null (backwards-compatible sticky)", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    const result = inferenceProfileSessionResponseSchema.parse(
      await putHandler({
        pathParams: { id: convId },
        body: { profile: "fast" },
      }),
    );

    expect(result.conversationId).toBe(convId);
    expect(result.profile).toBe("fast");
    expect(result.sessionId).toBeNull();
    expect(result.expiresAt).toBeNull();
  });

  test("PUT profile=A then PUT profile=B with ttlSeconds=600 → second response has replaced: { profile: A, sessionId, expiresAt }", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    // First PUT — session-backed A
    const first = inferenceProfileSessionResponseSchema.parse(
      await putHandler({
        pathParams: { id: convId },
        body: { profile: "fast", ttlSeconds: 300 },
      }),
    );

    const firstSessionId = first.sessionId;
    expect(firstSessionId).toBeTruthy();

    // Second PUT — session-backed B
    const second = inferenceProfileSessionResponseSchema.parse(
      await putHandler({
        pathParams: { id: convId },
        body: { profile: "slow", ttlSeconds: 600 },
      }),
    );

    expect(second.profile).toBe("slow");
    expect(second.replaced).not.toBeNull();
    expect(second.replaced!.profile).toBe("fast");
    expect(second.replaced!.sessionId).toBe(firstSessionId);
    expect(second.replaced!.expiresAt).toBeGreaterThan(0);
  });
});

describe("POST /v1/conversations/inference-profile-session (inference_profile_open)", () => {
  beforeEach(() => {
    clearConversations();
    seedProfiles({ fast: { provider: "anthropic", model: "model-a" } });
  });

  test("POST with ttlSeconds=600 → same shape as PUT: sessionId UUID, expiresAt, ttlSeconds=600", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    const result = inferenceProfileSessionResponseSchema.parse(
      await openHandler({
        body: { conversationId: convId, profile: "fast", ttlSeconds: 600 },
      }),
    );

    expect(result.conversationId).toBe(convId);
    expect(result.profile).toBe("fast");
    expect(result.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.expiresAt).toBeGreaterThan(Date.now());
    expect(result.ttlSeconds).toBe(600);
    expect(result.replaced).toBeNull();
  });
});

describe("GET /v1/conversations/inference-profile-sessions (inference_profile_list)", () => {
  beforeEach(() => {
    clearConversations();
    seedProfiles({ fast: { provider: "anthropic", model: "model-a" } });
  });

  test("GET inference-profile-sessions → returns sessions array with remainingSeconds", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    // Open a session
    await openHandler({
      body: { conversationId: convId, profile: "fast", ttlSeconds: 600 },
    });

    const result = listInferenceProfileSessionsResponseSchema.parse(
      await listHandler({ queryParams: {} }),
    );

    expect(result.sessions).toHaveLength(1);
    const session = result.sessions[0]!;
    expect(session.conversationId).toBe(convId);
    expect(session.profile).toBe("fast");
    expect(typeof session.sessionId).toBe("string");
    expect(session.remainingSeconds).toBeGreaterThan(0);
    expect(session.remainingSeconds).toBeLessThanOrEqual(600);
  });
});

describe("POST /v1/conversations/inference-profile-session/close (inference_profile_close)", () => {
  beforeEach(() => {
    clearConversations();
    seedProfiles({ fast: { provider: "anthropic", model: "model-a" } });
  });

  test("POST inference_profile_close → { noop: false, closed: { profile, sessionId } } after an open", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    // Open a session first
    const opened = inferenceProfileSessionResponseSchema.parse(
      await openHandler({
        body: { conversationId: convId, profile: "fast", ttlSeconds: 600 },
      }),
    );

    const openedSessionId = opened.sessionId;

    // Now close it
    const result = closeInferenceProfileSessionResponseSchema.parse(
      await closeHandler({
        body: { conversationId: convId },
      }),
    );

    expect(result.noop).toBe(false);
    expect(result.closed).not.toBeNull();
    expect(result.closed!.profile).toBe("fast");
    expect(result.closed!.sessionId).toBe(openedSessionId);
  });

  test("POST inference_profile_close with no active session → { noop: true, closed: null }", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId);

    const result = closeInferenceProfileSessionResponseSchema.parse(
      await closeHandler({
        body: { conversationId: convId },
      }),
    );

    expect(result.noop).toBe(true);
    expect(result.closed).toBeNull();
  });
});

describe("DELETE /v1/conversations/:id (deleteConversation)", () => {
  const deleteHandler = findHandler(
    CONVERSATION_MANAGEMENT_ROUTES,
    "deleteConversation",
  );

  beforeEach(() => {
    clearConversations();
    getDb().delete(cronJobs).run();
  });

  test("deleting the last conversation of a plugin-declared schedule keeps the schedule", async () => {
    // GIVEN a plugin-sourced schedule with a single run conversation
    const job = await upsertDeclaredSchedule("plugin:example/daily", {
      name: "daily",
      syntax: "cron",
      expression: "0 9 * * *",
      message: "Do the daily thing.",
      mode: "execute",
      enabled: true,
      definitionHash: "hash-1",
    });
    const convId = crypto.randomUUID();
    seedConversation(convId, job.id);

    // WHEN the conversation is deleted
    await deleteHandler({ pathParams: { id: convId } });

    // THEN the conversation is gone but the schedule row survives: its
    // lifecycle belongs to the reconciler, not conversation cleanup.
    expect(getDb().select().from(conversations).all()).toHaveLength(0);
    expect(getSchedule(job.id)).not.toBeNull();
  });

  test("deleting the last conversation of a user schedule still deletes the schedule", async () => {
    const job = await createSchedule({
      name: "imperative",
      message: "Do the thing.",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    const convId = crypto.randomUUID();
    seedConversation(convId, job.id);

    await deleteHandler({ pathParams: { id: convId } });

    expect(getDb().select().from(conversations).all()).toHaveLength(0);
    expect(getSchedule(job.id)).toBeNull();
  });
});

/**
 * Safety tests for DELETE /v1/conversations (clear all conversations).
 *
 * Covers:
 * - Route policy requires `settings.write` scope (not just `chat.write`)
 * - Missing X-Confirm-Destructive header returns BadRequestError
 * - Wrong header value returns BadRequestError
 * - Correct header clears data
 */

/** Look up a route's policy by endpoint+method on the route module's ROUTES. */
function routePolicy(endpoint: string, method?: string) {
  const route = ROUTES.find(
    (r) => r.endpoint === endpoint && (!method || r.method === method),
  );
  return route?.policy ?? null;
}

await initializeDb();

/** Build a synthetic AuthContext for testing. */
function buildAuthContext(overrides?: {
  principalType?: AuthContext["principalType"];
  scopes?: Scope[];
}): AuthContext {
  return {
    subject: "actor:self:test-principal",
    principalType: overrides?.principalType ?? "actor",
    assistantId: "self",
    actorPrincipalId: "test-principal",
    scopeProfile: "actor_client_v1",
    scopes: new Set(
      overrides?.scopes ?? [
        "chat.read",
        "chat.write",
        "approval.read",
        "approval.write",
      ],
    ),
    policyEpoch: 1,
  };
}

// ---------------------------------------------------------------------------
// Route policy tests (scope check — enforcePolicy level)
// ---------------------------------------------------------------------------

describe("DELETE /v1/conversations — route policy", () => {
  test("DELETE /conversations requires settings.write scope", () => {
    const policy = routePolicy("conversations", "DELETE");
    expect(policy).not.toBeNull();
    expect(policy!.requiredScopes).toContain("settings.write");
  });

  test("chat.write-only token is rejected with 403 for clear-all", () => {
    const policy = routePolicy("conversations", "DELETE");
    const ctx = buildAuthContext({
      scopes: ["chat.read", "chat.write"],
    });
    const result = enforcePolicy("conversations", policy, ctx);
    expect(result).not.toBeNull();
    expect(result!.status).toBe(403);
  });

  test("settings.write token is allowed through clear-all policy", () => {
    const policy = routePolicy("conversations", "DELETE");
    const ctx = buildAuthContext({
      scopes: ["settings.write"],
    });
    const result = enforcePolicy("conversations", policy, ctx);
    expect(result).toBeNull();
  });

  test("single-conversation DELETE only requires chat.write", () => {
    const policy = routePolicy("conversations/:id", "DELETE");
    expect(policy).not.toBeNull();
    expect(policy!.requiredScopes).toContain("chat.write");
    expect(policy!.requiredScopes).not.toContain("settings.write");

    const ctx = buildAuthContext({
      scopes: ["chat.read", "chat.write"],
    });
    const result = enforcePolicy("conversations/:id", policy, ctx);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Route handler tests (header check + happy path)
// ---------------------------------------------------------------------------

describe("DELETE /v1/conversations — route handler", () => {
  const clearRoute = ROUTES.find(
    (r) => r.operationId === "clearAllConversations",
  )!;

  test("missing X-Confirm-Destructive header throws BadRequestError", async () => {
    await expect(
      Promise.resolve().then(() =>
        clearRoute.handler({
          pathParams: {},
          body: {},
          headers: {},
        }),
      ),
    ).rejects.toThrow(BadRequestError);
  });

  test("wrong X-Confirm-Destructive header value throws BadRequestError", async () => {
    await expect(
      Promise.resolve().then(() =>
        clearRoute.handler({
          pathParams: {},
          body: {},
          headers: { "x-confirm-destructive": "wrong-value" },
        }),
      ),
    ).rejects.toThrow(BadRequestError);
  });

  test("correct header clears data", async () => {
    const conv = createConversation("safety-test-conv");
    await addMessage(conv.id, "user", "hello from safety test");
    expect(getConversation(conv.id)).not.toBeNull();

    const result = await clearRoute.handler({
      pathParams: {},
      body: {},
      headers: { "x-confirm-destructive": "clear-all-conversations" },
    });
    expect(result).toBeUndefined();

    expect(getConversation(conv.id)).toBeNull();
  });
});

/**
 * Tests that deleting a conversation with an associated schedule job also
 * deletes the schedule, preventing orphaned scheduled automations.
 */

await initializeDb();

const deleteRoute = ROUTES.find((r) => r.operationId === "deleteConversation")!;

describe("DELETE /conversations/:id — schedule cleanup", () => {
  beforeEach(() => {
    getSqlite().run("DELETE FROM cron_runs");
    getSqlite().run("DELETE FROM cron_jobs");
    getMemorySqlite()!.run("DELETE FROM memory_graph_nodes");
    getMemorySqlite()!.run("DELETE FROM memory_segments");
    getMemorySqlite()!.run("DELETE FROM memory_summaries");
    getMemorySqlite()!.run("DELETE FROM memory_embeddings");
    getMemorySqlite()!.run("DELETE FROM memory_jobs");
    getSqlite().run("DELETE FROM tool_invocations");
    getLogsSqlite()!.run("DELETE FROM llm_request_logs");
    getSqlite().run("DELETE FROM messages");
    getSqlite().run("DELETE FROM conversations");
  });

  test("deleting a conversation with a scheduleJobId removes the schedule", async () => {
    const schedule = await createSchedule({
      name: "Daily standup",
      expression: "0 9 * * 1-5",
      message: "Time for standup!",
    });

    const conv = createConversation({
      source: "schedule",
      scheduleJobId: schedule.id,
    });

    expect(getSchedule(schedule.id)).not.toBeNull();

    await deleteRoute.handler({
      pathParams: { id: conv.id },
      body: {},
      headers: {},
    });

    expect(getSchedule(schedule.id)).toBeNull();
    expect(getConversation(conv.id)).toBeNull();
  });

  test("deleting a conversation without a scheduleJobId does not affect schedules", async () => {
    const schedule = await createSchedule({
      name: "Unrelated schedule",
      expression: "0 12 * * *",
      message: "Noon check",
    });

    const conv = createConversation("no-schedule-conv");

    await deleteRoute.handler({
      pathParams: { id: conv.id },
      body: {},
      headers: {},
    });

    expect(getSchedule(schedule.id)).not.toBeNull();
    expect(getConversation(conv.id)).toBeNull();
  });

  test("deleting a conversation with a schedule also removes its cron_runs", async () => {
    const schedule = await createSchedule({
      name: "Recurring job",
      expression: "0 9 * * *",
      message: "Daily task",
    });

    const conv = createConversation({
      source: "schedule",
      scheduleJobId: schedule.id,
    });

    const now = Date.now();
    getSqlite()
      .query(
        `INSERT INTO cron_runs (id, job_id, conversation_id, status, started_at, created_at)
         VALUES ('run-1', ?, ?, 'ok', ?, ?)`,
      )
      .run(schedule.id, conv.id, now, now);

    const runBefore = getSqlite()
      .query("SELECT * FROM cron_runs WHERE id = 'run-1'")
      .get();
    expect(runBefore).not.toBeNull();

    await deleteRoute.handler({
      pathParams: { id: conv.id },
      body: {},
      headers: {},
    });

    expect(getSchedule(schedule.id)).toBeNull();
    const runAfter = getSqlite()
      .query("SELECT * FROM cron_runs WHERE id = 'run-1'")
      .get();
    expect(runAfter).toBeNull();
  });

  test("deleting one of multiple conversations sharing a schedule preserves the schedule", async () => {
    const schedule = await createSchedule({
      name: "Recurring daily",
      expression: "0 9 * * *",
      message: "Daily task",
    });

    const conv1 = createConversation({
      source: "schedule",
      scheduleJobId: schedule.id,
    });
    createConversation({
      source: "schedule",
      scheduleJobId: schedule.id,
    });

    await deleteRoute.handler({
      pathParams: { id: conv1.id },
      body: {},
      headers: {},
    });

    expect(getSchedule(schedule.id)).not.toBeNull();
  });

  test("deleting one scheduled conversation does not affect other schedules", async () => {
    const scheduleA = await createSchedule({
      name: "Schedule A",
      expression: "0 9 * * *",
      message: "Task A",
    });
    const scheduleB = await createSchedule({
      name: "Schedule B",
      expression: "0 17 * * *",
      message: "Task B",
    });

    const convA = createConversation({
      source: "schedule",
      scheduleJobId: scheduleA.id,
    });
    createConversation({
      source: "schedule",
      scheduleJobId: scheduleB.id,
    });

    await deleteRoute.handler({
      pathParams: { id: convA.id },
      body: {},
      headers: {},
    });

    expect(getSchedule(scheduleA.id)).toBeNull();
    expect(getSchedule(scheduleB.id)).not.toBeNull();
  });
});

await initializeDb();

const pluginsRoute = ROUTES.find(
  (r) => r.operationId === "conversations_by_id_enabledplugins_put",
)!;

function clearTables(): void {
  const db = getDb();
  db.run("DELETE FROM conversation_assistant_attention_state");
  db.run("DELETE FROM external_conversation_bindings");
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

describe("PUT /v1/conversations/:id/enabledplugins", () => {
  beforeEach(() => {
    clearTables();
  });

  afterAll(() => {
    resetDbForTesting();
  });

  test("persists a string[] scope and reflects it on the conversation", async () => {
    const conversation = createConversation("enabledplugins-route");

    const result = await pluginsRoute.handler({
      pathParams: { id: conversation.id },
      body: { enabledPlugins: ["plugin-a", "plugin-b"] },
      headers: {},
    });

    expect(result).toMatchObject({
      conversationId: conversation.id,
      enabledPlugins: ["plugin-a", "plugin-b"],
    });
    expect(getConversation(conversation.id)?.enabledPlugins).toEqual([
      "plugin-a",
      "plugin-b",
    ]);

    // The HTTP conversation-detail response (what the web `conversationsByIdGet`
    // reads) must also carry the scope, not just the internal DB getter.
    const detail = buildConversationDetailResponse(conversation.id);
    expect(detail?.conversation.enabledPlugins).toEqual([
      "plugin-a",
      "plugin-b",
    ]);
  });

  test("detail response omits enabledPlugins by default and preserves an explicit []", async () => {
    const conversation = createConversation("enabledplugins-detail-shape");

    // Default (no per-chat restriction): the field is omitted from the wire.
    expect(
      "enabledPlugins" in
        buildConversationDetailResponse(conversation.id)!.conversation,
    ).toBe(false);

    // Explicit empty scope (user cleared all optional plugins): preserved as [].
    await pluginsRoute.handler({
      pathParams: { id: conversation.id },
      body: { enabledPlugins: [] },
      headers: {},
    });
    expect(
      buildConversationDetailResponse(conversation.id)?.conversation
        .enabledPlugins,
    ).toEqual([]);
  });

  test("clears the scope to default when enabledPlugins is null", async () => {
    const conversation = createConversation("enabledplugins-clear");

    await pluginsRoute.handler({
      pathParams: { id: conversation.id },
      body: { enabledPlugins: ["plugin-x"] },
      headers: {},
    });
    expect(getConversation(conversation.id)?.enabledPlugins).toEqual([
      "plugin-x",
    ]);

    const result = await pluginsRoute.handler({
      pathParams: { id: conversation.id },
      body: { enabledPlugins: null },
      headers: {},
    });

    expect(result).toMatchObject({
      conversationId: conversation.id,
      enabledPlugins: null,
    });
    expect(getConversation(conversation.id)?.enabledPlugins).toBeNull();
  });

  test("rejects a non-array, non-null body with BadRequestError", async () => {
    const conversation = createConversation("enabledplugins-bad");

    await expect(
      pluginsRoute.handler({
        pathParams: { id: conversation.id },
        body: { enabledPlugins: "not-an-array" },
        headers: {},
      }),
    ).rejects.toThrow(BadRequestError);
    expect(getConversation(conversation.id)?.enabledPlugins).toBeNull();
  });

  test("rejects an array containing a non-string with BadRequestError", async () => {
    const conversation = createConversation("enabledplugins-bad-element");

    await expect(
      pluginsRoute.handler({
        pathParams: { id: conversation.id },
        body: { enabledPlugins: ["ok", 123] },
        headers: {},
      }),
    ).rejects.toThrow(BadRequestError);
    expect(getConversation(conversation.id)?.enabledPlugins).toBeNull();
  });

  test("rejects a missing enabledPlugins field without clearing the scope", async () => {
    const conversation = createConversation("enabledplugins-missing");
    // Seed an explicit scope, then send a body with no `enabledPlugins`.
    setConversationEnabledPlugins(conversation.id, ["plugin-a"]);

    await expect(
      pluginsRoute.handler({
        pathParams: { id: conversation.id },
        body: {},
        headers: {},
      }),
    ).rejects.toThrow(BadRequestError);
    // The existing scope must survive a malformed request (null is the only
    // explicit clear signal).
    expect(getConversation(conversation.id)?.enabledPlugins).toEqual([
      "plugin-a",
    ]);
  });

  test("throws NotFoundError when the conversation does not exist", async () => {
    await expect(
      pluginsRoute.handler({
        pathParams: { id: "missing" },
        body: { enabledPlugins: [] },
        headers: {},
      }),
    ).rejects.toThrow(NotFoundError);
  });
});

/**
 * Tests that deleting a conversation with an associated schedule job also
 * deletes the schedule, preventing orphaned scheduled automations.
 */

/**
 * Tests that the conversation list/detail HTTP responses serialize the
 * per-conversation `inferenceProfile` override.
 *
 * The macOS chat picker pill reads `inferenceProfile` from
 * `GET /v1/conversations` and `GET /v1/conversations/:id`. Without it the
 * pill renders "Default" for every conversation after an app restart, even
 * when the DB has a pinned profile.
 */

await initializeDb();

describe("conversation HTTP responses include inferenceProfile", () => {
  beforeEach(clearTables);

  afterAll(resetDbForTesting);

  test("GET /v1/conversations includes inferenceProfile for pinned conversations and omits it when unset", async () => {
    const pinned = createConversation("Pinned-profile conversation");
    const unset = createConversation("Default-profile conversation");
    await setConversationInferenceProfile(pinned.id, "quality-optimized");

    const response = await requestRuntime("/v1/conversations", {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversations: z.array(
          z.looseObject({
            id: z.string(),
            title: z.string(),
            inferenceProfile: z.string().optional(),
          }),
        ),
      })
      .parse(await response.json());
    const pinnedListed = body.conversations.find((c) => c.id === pinned.id);
    const unsetListed = body.conversations.find((c) => c.id === unset.id);
    expect(pinnedListed).toBeDefined();
    expect(unsetListed).toBeDefined();
    expect(pinnedListed?.inferenceProfile).toBe("quality-optimized");
    expect(unsetListed?.inferenceProfile).toBeUndefined();
  });

  test("GET /v1/conversations/:id includes inferenceProfile in the detail response", async () => {
    const conv = createConversation("Detail-profile conversation");
    await setConversationInferenceProfile(conv.id, "balanced");

    const response = await requestRuntime(`/v1/conversations/${conv.id}`, {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = z
      .looseObject({
        conversation: z.looseObject({
          id: z.string(),
          title: z.string(),
          inferenceProfile: z.string().optional(),
        }),
      })
      .parse(await response.json());
    expect(body.conversation.id).toBe(conv.id);
    expect(body.conversation.inferenceProfile).toBe("balanced");
  });

  function clearTables(): void {
    const db = getDb();
    db.run("DELETE FROM conversation_assistant_attention_state");
    db.run("DELETE FROM external_conversation_bindings");
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  }
});

const surfaceHandler = findHandler(
  CONVERSATION_MANAGEMENT_ROUTES,
  "surfaceConversation",
);
describe("POST /v1/conversations/:id/surface", () => {
  const publishedListAndMetadata: Array<{
    reason: string;
    conversationIds: string | string[];
  }> = [];
  afterEach(() => mock.restore());
  beforeEach(() => {
    spyOn(
      syncEvents,
      "publishConversationListAndMetadataChanged",
    ).mockImplementation((reason, conversationIds) => {
      publishedListAndMetadata.push({ reason, conversationIds });
    });
    clearConversations();
    publishedListAndMetadata.length = 0;
  });

  test("surfaces a background conversation and returns the timestamp", () => {
    const id = createConversation({
      title: "Background run",
      conversationType: "background",
      source: "test",
    }).id;
    const before = Date.now();
    const response = z
      .looseObject({
        ok: z.boolean(),
        conversationId: z.string(),
        surfacedAt: z.union([z.null(), z.number()]),
      })
      .parse(
        surfaceHandler({
          pathParams: { id },
          body: { surfaced: true },
        }),
      );
    expect(response.ok).toBe(true);
    expect(response.conversationId).toBe(id);
    expect(response.surfacedAt).toBeGreaterThanOrEqual(before);
  });

  test("publishes a shape-changing list invalidation after the write", () => {
    const id = createConversation({
      title: "Background run",
      conversationType: "background",
      source: "test",
    }).id;
    surfaceHandler({ pathParams: { id }, body: { surfaced: true } });
    expect(publishedListAndMetadata).toEqual([
      { reason: "reordered", conversationIds: id },
    ]);
  });

  test("clearing returns surfacedAt null", () => {
    const id = createConversation({
      title: "Background run",
      conversationType: "background",
      source: "test",
    }).id;
    surfaceHandler({ pathParams: { id }, body: { surfaced: true } });
    const response = z
      .looseObject({
        ok: z.boolean(),
        conversationId: z.string(),
        surfacedAt: z.union([z.null(), z.number()]),
      })
      .parse(
        surfaceHandler({
          pathParams: { id },
          body: { surfaced: false },
        }),
      );
    expect(response.surfacedAt).toBeNull();
  });

  test("404s for an unknown conversation id", () => {
    expect(() =>
      surfaceHandler({
        pathParams: { id: crypto.randomUUID() },
        body: { surfaced: true },
      }),
    ).toThrow(NotFoundError);
  });

  test("400s when surfaced is missing or not a boolean", () => {
    const id = createConversation({
      title: "Background run",
      conversationType: "background",
      source: "test",
    }).id;
    expect(() => surfaceHandler({ pathParams: { id }, body: {} })).toThrow(
      BadRequestError,
    );
    expect(() =>
      surfaceHandler({ pathParams: { id }, body: { surfaced: "yes" } }),
    ).toThrow(BadRequestError);
  });
});

describe("POST /v1/conversations/fork", () => {
  beforeEach(clearTables);

  afterAll(resetDbForTesting);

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

    const forkResponse = await requestRuntime("/v1/conversations/fork", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...actorIdentityHeaders },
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

    const detailResponse = await requestRuntime(
      `/v1/conversations/${forkBody.conversation.id}`,
      { headers: actorIdentityHeaders },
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

    const response = await requestRuntime("/v1/conversations/fork", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...actorIdentityHeaders },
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
    const response = await requestRuntime("/v1/conversations/fork", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...actorIdentityHeaders },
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

    const missingMessageResponse = await requestRuntime(
      "/v1/conversations/fork",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...actorIdentityHeaders,
        },
        body: JSON.stringify({
          conversationId: source.id,
          throughMessageId: "missing-message-id",
        }),
      },
    );

    expect(missingMessageResponse.status).toBe(404);
    expect(await missingMessageResponse.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: `Message missing-message-id does not belong to conversation ${source.id}`,
      },
    });

    const crossConversationResponse = await requestRuntime(
      "/v1/conversations/fork",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...actorIdentityHeaders,
        },
        body: JSON.stringify({
          conversationId: source.id,
          throughMessageId: otherMessage.id,
        }),
      },
    );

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

    const response = await requestRuntime("/v1/conversations/fork", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...actorIdentityHeaders,
        "x-cadet-scope-profile": "ui_page_v1",
      },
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
});
