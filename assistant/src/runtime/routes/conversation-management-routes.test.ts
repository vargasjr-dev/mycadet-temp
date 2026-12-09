/**
 * Tests for inference-profile route handlers.
 *
 * Exercises:
 *  - PUT /v1/conversations/:id/inference-profile (extended with ttlSeconds/sessionId)
 *  - POST /v1/conversations/inference-profile-session (inference_profile_open)
 *  - GET  /v1/conversations/inference-profile-sessions (inference_profile_list)
 *  - POST /v1/conversations/inference-profile-session/close (inference_profile_close)
 */

import { beforeEach, describe, expect, test } from "bun:test";

// Stub the event hub to avoid spinning up real SSE infrastructure.
setBroadcastOverrideForTesting(() => {});
setHubPublishOverrideForTesting(() => {});

// The REAL secure-keys module pinned to a live memory backend; seeded
// connections get their declared credential path seeded (see
// seedKeyedConnection) so pinning still counts them as credentialed.
import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";

const secureKeys = useMemorySecureKeyMap();

import { mock } from "bun:test";

import { eq } from "drizzle-orm";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import {
  addMessage,
  clearAll,
  createConversation,
  getConversation,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { conversations } from "../../persistence/schema/conversations.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import { cronJobs } from "../../persistence/schema/infrastructure.js";
import {
  createSchedule,
  getSchedule,
  upsertDeclaredSchedule,
} from "../../schedule/schedule-store.js";
import {
  setBroadcastOverrideForTesting,
  setHubPublishOverrideForTesting,
} from "../assistant-event-hub.js";
import { enforcePolicy } from "../auth/route-policy.js";
import type { AuthContext, Scope } from "../auth/types.js";
import {
  createConversationResponseSchema,
  ROUTES as CONVERSATION_MANAGEMENT_ROUTES,
  ROUTES,
} from "./conversation-management-routes.js";
import { BadRequestError } from "./errors.js";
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

// Auth is NOT disabled — we need enforcePolicy to actually check scopes.
let authDisabled = false;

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
    authDisabled = false;
    const policy = routePolicy("conversations", "DELETE");
    expect(policy).not.toBeNull();
    expect(policy!.requiredScopes).toContain("settings.write");
  });

  test("chat.write-only token is rejected with 403 for clear-all", () => {
    authDisabled = false;
    const policy = routePolicy("conversations", "DELETE");
    const ctx = buildAuthContext({
      scopes: ["chat.read", "chat.write"],
    });
    const result = enforcePolicy("conversations", policy, ctx);
    expect(result).not.toBeNull();
    expect(result!.status).toBe(403);
  });

  test("settings.write token is allowed through clear-all policy", () => {
    authDisabled = false;
    const policy = routePolicy("conversations", "DELETE");
    const ctx = buildAuthContext({
      scopes: ["settings.write"],
    });
    const result = enforcePolicy("conversations", policy, ctx);
    expect(result).toBeNull();
  });

  test("single-conversation DELETE only requires chat.write", () => {
    authDisabled = false;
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

mock.module("../../config/env.js", () => ({
  isHttpAuthDisabled: () => authDisabled,
  hasUngatedHttpAuthDisabled: () => false,
}));
mock.module("../../daemon/handlers/conversations.js", () => ({
  cancelGeneration: () => true,
  clearAllConversations: async () => {
    await clearAll();
    return 0;
  },
  switchConversation: async () => null,
  undoLastMessage: async () => null,
}));
