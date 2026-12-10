/**
 * Regression test: POST /v1/conversations/:id/cancel must resolve the
 * conversation key to the internal conversation ID before calling
 * cancelGeneration(). Without resolveConversationId(), the cancel
 * endpoint receives the client's local conversation key (which differs
 * from the daemon's internal ID), fails to find the conversation, and
 * silently ignores the cancel — leaving the stream running.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { mockAuthContext } from "../__tests__/helpers/mock-actor-context.js";

let cancelledId: string | undefined;
mock.module("../daemon/handlers/conversations.js", () => ({
  cancelGeneration: (id: string) => {
    cancelledId = id;
    return true;
  },
  switchConversation: async () => null,
  clearAllConversations: async () => 0,
  undoLastMessage: async () => null,
}));

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach } from "bun:test";

import { eq } from "drizzle-orm";

import { assertNotLiveDb } from "../__tests__/assert-not-live-db.js";
import type { AssistantEventEnvelope } from "../api/index.js";
import { recoverRestingTrustContext } from "../daemon/conversation-resting-trust.js";
import { buildAssistantEvent } from "../runtime/assistant-event.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import {
  _resetStreamStateForTesting,
  _simulateRestartForTesting,
  getCurrentSeq,
  stampAndBuffer,
} from "../runtime/assistant-stream-state.js";
import { RuntimeHttpServer } from "../runtime/http-server.js";
import { ROUTES } from "../runtime/routes/conversation-management-routes.js";
import { routeDefinitionsToHTTPRoutes } from "../runtime/routes/http-adapter.js";
import { setConversationOriginChannelIfUnset } from "./conversation-crud.js";
import { getOrCreateConversation } from "./conversation-key-store.js";
import { _resetFirstConversationSeenForTesting } from "./conversation-key-store.js";
import { getDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { conversationKeys, conversations } from "./schema/conversations.js";

await initializeDb();

describe("POST /v1/conversations/:id/cancel", () => {
  const priorDisableHttpAuth = process.env.DISABLE_HTTP_AUTH;

  beforeAll(() => {
    process.env.DISABLE_HTTP_AUTH = "true";
  });

  afterAll(() => {
    if (priorDisableHttpAuth === undefined) {
      delete process.env.DISABLE_HTTP_AUTH;
    } else {
      process.env.DISABLE_HTTP_AUTH = priorDisableHttpAuth;
    }
  });

  const cancelRoute = ROUTES.find(
    (r) => r.operationId === "cancelConversationGeneration",
  )!;

  test("resolves conversation key to internal ID before cancelling", () => {
    cancelledId = undefined;
    const conversationKey = "client-local-uuid-abc123";
    const mapping = getOrCreateConversation(conversationKey);
    const internalId = mapping.conversationId;

    expect(internalId).not.toBe(conversationKey);

    const result = cancelRoute.handler({
      pathParams: { id: conversationKey },
      body: {},
      headers: {},
    });

    expect(cancelledId!).toBe(internalId);
    expect(result).toEqual({
      ok: true,
      cancelled: true,
      conversationId: internalId,
    });
  });

  test("falls back to raw ID when key is not in the mapping", () => {
    cancelledId = undefined;
    const directId = "direct-conversation-id";

    const result = cancelRoute.handler({
      pathParams: { id: directId },
      body: {},
      headers: {},
    });

    expect(cancelledId!).toBe(directId);
    expect(result).toEqual({
      ok: true,
      cancelled: true,
      conversationId: directId,
    });
  });

  test("HTTP adapter returns a serializable 202 response", async () => {
    cancelledId = undefined;
    const directId = "direct-http-conversation-id";
    const [httpRoute] = routeDefinitionsToHTTPRoutes([cancelRoute]);
    const url = new URL(`http://localhost/v1/conversations/${directId}/cancel`);

    const response = await httpRoute.handler({
      req: new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      url,
      params: { id: directId },
      authContext: mockAuthContext(),
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      ok: true,
      cancelled: true,
      conversationId: directId,
    });
    expect(cancelledId!).toBe(directId);
  });

  test("route definition advertises the cancellation response body", () => {
    expect(cancelRoute.responseStatus).toBe("202");
    expect(cancelRoute.responseBody).toBeDefined();
  });
});

/**
 * `getOrCreateConversation` doubles as the first-conversation bootstrap
 * bookkeeper: the first standard conversation is the onboarding one (keep
 * BOOTSTRAP.md), and the second means onboarding is over (delete it).
 *
 * Onboarding also mints internal side threads (research, personality rewrite,
 * identity rewrite) as `conversationType: "background"` rows that the user
 * never opens. Those must be completely inert with respect to this bookkeeping:
 * if a hidden side thread consumed the first-conversation slot, the user's
 * FIRST visible chat would look like the second conversation and lose
 * BOOTSTRAP.md before its opening turn.
 */

const testDir = process.env.CADET_WORKSPACE_DIR!;
const conversationsDir = join(testDir, "conversations");
mkdirSync(conversationsDir, { recursive: true });

await initializeDb();

const bootstrapPath = join(testDir, "BOOTSTRAP.md");
const bootstrapReferencePath = join(testDir, "BOOTSTRAP-REFERENCE.md");

function seedBootstrapFiles(): void {
  writeFileSync(bootstrapPath, "# First run\n", "utf-8");
  writeFileSync(bootstrapReferencePath, "# Reference\n", "utf-8");
}

beforeEach(() => {
  const db = getDb();
  db.delete(conversationKeys).run();
  db.delete(conversations).run();

  assertNotLiveDb(conversationsDir);
  rmSync(conversationsDir, { recursive: true, force: true });
  mkdirSync(conversationsDir, { recursive: true });

  // `firstConversationSeen` is module-level (process-global) state, so each
  // test has to replay the fresh-install sequence from a known-clean flag.
  _resetFirstConversationSeenForTesting();
  seedBootstrapFiles();
});

describe("getOrCreateConversation bootstrap bookkeeping", () => {
  test("background side threads do not consume the first-conversation slot", () => {
    // The exact onboarding sequence: three hidden side threads, then the
    // user's first real chat.
    for (const key of ["onboarding-research", "personality", "identity"]) {
      const created = getOrCreateConversation(key, {
        conversationType: "background",
      });
      expect(created.created).toBe(true);
      expect(created.conversationType).toBe("background");
      expect(existsSync(bootstrapPath)).toBe(true);
    }

    const firstVisible = getOrCreateConversation("user-first-chat");
    expect(firstVisible.created).toBe(true);
    expect(firstVisible.conversationType).toBe("standard");

    // The user's first visible chat is still the FIRST conversation as far as
    // onboarding is concerned, so its first-run context survives.
    expect(existsSync(bootstrapPath)).toBe(true);
    expect(existsSync(bootstrapReferencePath)).toBe(true);
  });

  test("a background create after the first standard one is still inert", () => {
    getOrCreateConversation("user-first-chat");
    expect(existsSync(bootstrapPath)).toBe(true);

    getOrCreateConversation("side-thread", { conversationType: "background" });
    expect(existsSync(bootstrapPath)).toBe(true);
    expect(existsSync(bootstrapReferencePath)).toBe(true);
  });

  test("the second standard conversation still deletes the bootstrap files", () => {
    getOrCreateConversation("first-chat");
    expect(existsSync(bootstrapPath)).toBe(true);

    getOrCreateConversation("second-chat");
    expect(existsSync(bootstrapPath)).toBe(false);
    expect(existsSync(bootstrapReferencePath)).toBe(false);
  });

  test("background creates interleaved with standard ones do not shift the slot", () => {
    getOrCreateConversation("bg-a", { conversationType: "background" });
    getOrCreateConversation("first-chat");
    getOrCreateConversation("bg-b", { conversationType: "background" });
    expect(existsSync(bootstrapPath)).toBe(true);

    // Only the second STANDARD conversation ends onboarding.
    getOrCreateConversation("second-chat");
    expect(existsSync(bootstrapPath)).toBe(false);
  });

  test("resolving an existing key never re-runs the bookkeeping", () => {
    const first = getOrCreateConversation("first-chat");
    const again = getOrCreateConversation("first-chat");
    expect(again.created).toBe(false);
    expect(again.conversationId).toBe(first.conversationId);
    expect(existsSync(bootstrapPath)).toBe(true);
  });
});

mkdirSync(conversationsDir, { recursive: true });

await initializeDb();

beforeEach(() => {
  const db = getDb();
  db.delete(conversationKeys).run();
  db.delete(conversations).run();

  rmSync(conversationsDir, { recursive: true, force: true });
  mkdirSync(conversationsDir, { recursive: true });
});

describe("conversation-key-store disk view", () => {
  test("creates disk-view directory on first key use and reuses it on second call", () => {
    const first = getOrCreateConversation("client-key");
    expect(first.created).toBe(true);

    const db = getDb();
    const conversation = db
      .select({ id: conversations.id, createdAt: conversations.createdAt })
      .from(conversations)
      .where(eq(conversations.id, first.conversationId))
      .get();
    expect(conversation).not.toBeUndefined();

    const expectedDirName = `${new Date(conversation!.createdAt).toISOString().replace(/:/g, "-")}_${first.conversationId}`;
    const metaPath = join(conversationsDir, expectedDirName, "meta.json");
    expect(existsSync(metaPath)).toBe(true);

    const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
    expect(meta.id).toBe(first.conversationId);
    expect(meta.title).toBe("conversation.title.generating");
    expect(meta.type).toBe("standard");
    expect(meta.channel).toBeNull();
    expect(readdirSync(conversationsDir)).toEqual([expectedDirName]);

    const second = getOrCreateConversation("client-key");
    expect(second.created).toBe(false);
    expect(second.conversationId).toBe(first.conversationId);

    const conversationRows = db
      .select({ id: conversations.id })
      .from(conversations)
      .all();
    const keyRows = db
      .select({ id: conversationKeys.id })
      .from(conversationKeys)
      .all();
    expect(conversationRows).toHaveLength(1);
    expect(keyRows).toHaveLength(1);
    expect(readdirSync(conversationsDir)).toEqual([expectedDirName]);
  });

  test("seeds the seq alignment baseline from the global counter at creation", () => {
    // Regression: this insert used to omit `seq`, so key-materialized
    // conversations (the web's first-send path) reported `seq: null` on
    // /messages for their entire first turn — the anchor-less snapshot that
    // let mid-turn refetches wipe streamed transcript content on clients.
    _resetStreamStateForTesting();
    const event: AssistantEventEnvelope = {
      id: "seed-evt",
      conversationId: "other-conversation",
      emittedAt: new Date().toISOString(),
      message: {
        type: "assistant_text_delta",
        conversationId: "other-conversation",
        text: "x",
      },
    };
    stampAndBuffer(event);
    const baseline = getCurrentSeq();
    expect(baseline).toBeGreaterThan(0);

    const created = getOrCreateConversation("seed-key");
    const row = getDb()
      .select({ seq: conversations.seq })
      .from(conversations)
      .where(eq(conversations.id, created.conversationId))
      .get();
    expect(row?.seq).toBe(baseline);
  });

  test("seeds from the persisted seq ceiling after a daemon restart", () => {
    // A restarted process with a warm workspace has stamped nothing yet, but
    // the reservation file proves every previously emitted seq is at or below
    // its ceiling — a conversation created before the first stamp must seed
    // from that ceiling, not report NULL as if the assistant were brand new.
    _resetStreamStateForTesting();
    const event: AssistantEventEnvelope = {
      id: "restart-evt",
      conversationId: "other-conversation",
      emittedAt: new Date().toISOString(),
      message: {
        type: "assistant_text_delta",
        conversationId: "other-conversation",
        text: "x",
      },
    };
    stampAndBuffer(event);
    _simulateRestartForTesting();

    const created = getOrCreateConversation("restart-key");
    const row = getDb()
      .select({ seq: conversations.seq })
      .from(conversations)
      .where(eq(conversations.id, created.conversationId))
      .get();
    expect(row?.seq).toBe(getCurrentSeq());
    expect(row?.seq).toBeGreaterThan(0);
  });

  test("stores NULL seq when nothing has been stamped yet (cold process)", () => {
    // getCurrentSeq() === 0 means no event was ever emitted; clients must
    // cold-start rather than align to seq 0, so the column stays NULL.
    _resetStreamStateForTesting();
    expect(getCurrentSeq()).toBe(0);

    const created = getOrCreateConversation("cold-key");
    const row = getDb()
      .select({ seq: conversations.seq })
      .from(conversations)
      .where(eq(conversations.id, created.conversationId))
      .get();
    expect(row?.seq).toBeNull();
  });
});

/**
 * The key store attributes a channel conversation when it materializes it.
 *
 * This is the principal inbound seam: a new Slack, Telegram, or phone
 * conversation gets its row here, before the daemon's own creation path is
 * ever consulted. Stamping only in `createConversation` therefore misses the
 * case that matters most, which is why these cases exist separately.
 *
 * The trust assertion at the end is the one worth protecting. `origin_channel`
 * is what `recoverRestingTrustContext` reads, and the native channel recovers
 * INTERNAL_GUARDIAN_TRUST_CONTEXT on every later wake and boot-resume. A
 * remote conversation that reached this seam unattributed, or attributed as
 * native, would resume as the guardian's own.
 */

await initializeDb();

function rawOriginChannel(id: string): string | null {
  const row = getDb()
    .select({ originChannel: conversations.originChannel })
    .from(conversations)
    .where(eq(conversations.id, id))
    .get();
  return row?.originChannel ?? null;
}

beforeEach(() => {
  getDb().delete(conversations).run();
});

describe("materializing a conversation from a channel key", () => {
  test("stamps the channel at creation, before any message", () => {
    const { conversationId, created } = getOrCreateConversation(
      "default:slack:slack",
      { origin: "slack" },
    );

    expect(created).toBe(true);
    expect(rawOriginChannel(conversationId)).toBe("slack");
  });

  test("the first message does not change what creation established", () => {
    // Attribution is guarded on `IS NULL`, so a row attributed at creation is
    // never re-claimed. Before and after the first message agree.
    const { conversationId } = getOrCreateConversation("default:slack:slack", {
      origin: "slack",
    });
    const atCreation = rawOriginChannel(conversationId);

    setConversationOriginChannelIfUnset(conversationId, "telegram");

    expect(rawOriginChannel(conversationId)).toBe(atCreation);
    expect(rawOriginChannel(conversationId)).toBe("slack");
  });

  test("reusing an existing key does not re-attribute it", () => {
    const first = getOrCreateConversation("default:slack:slack", {
      origin: "slack",
    });

    const second = getOrCreateConversation("default:slack:slack", {
      origin: "cadet",
    });

    expect(second.created).toBe(false);
    expect(second.conversationId).toBe(first.conversationId);
    expect(rawOriginChannel(first.conversationId)).toBe("slack");
  });

  test("a caller that states no origin leaves the column unset", () => {
    const { conversationId } = getOrCreateConversation("some:other:key");

    expect(rawOriginChannel(conversationId)).toBeNull();
  });
});

describe("what the attribution protects", () => {
  test("a channel conversation recovers no resting trust", () => {
    // The property the whole change exists to hold. Driven through the
    // creation seam rather than a raw column write, so it fails if creation
    // ever stops attributing the row.
    const { conversationId } = getOrCreateConversation("default:slack:slack", {
      origin: "slack",
    });

    expect(recoverRestingTrustContext(conversationId)).toBeNull();
  });

  test("a native conversation still recovers guardian trust", () => {
    // The other half: attributing at creation must not withdraw trust from
    // the guardian's own conversations, or every local wake regresses.
    const { conversationId } = getOrCreateConversation("native-key", {
      origin: "cadet",
    });

    expect(recoverRestingTrustContext(conversationId)).not.toBeNull();
  });
});

/**
 * HTTP-layer integration tests for GET /v1/events (SSE assistant-events endpoint).
 *
 * Tests:
 *   - 401 unauthorized (missing bearer token)
 *   - 200 when conversationKey is omitted (unfiltered subscription)
 *   - Happy path: stream receives a published AssistantEventEnvelope
 *   - Unfiltered: streams events from multiple conversations
 */

await initializeDb();

const AUTH_HEADERS = {
  "x-cadet-subject": "actor:self:test",
  "x-cadet-principal-type": "actor",
  "x-cadet-scope-profile": "actor_client_v1",
};

describe("SSE assistant-events endpoint", async () => {
  let server: RuntimeHttpServer;
  let port: number;

  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM conversations");
  });

  async function startServer(): Promise<void> {
    server = new RuntimeHttpServer({ port: 0 });
    await server.start();
    port = server.actualPort;
  }

  async function stopServer(): Promise<void> {
    await server?.stop();
  }

  function eventsUrl(params = ""): string {
    return `http://127.0.0.1:${port}/v1/events${params ? `?${params}` : ""}`;
  }

  // ── Auth ──────────────────────────────────────────────────────────────────

  test("401 when bearer token is missing", async () => {
    await startServer();

    const res = await fetch(eventsUrl("conversationKey=test-noauth"));
    expect(res.status).toBe(401);
    // Consume body to prevent resource leak
    await res.body?.cancel();

    await stopServer();
  });

  test("401 when bearer token is wrong", async () => {
    await startServer();

    const res = await fetch(eventsUrl("conversationKey=test-badauth"), {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);
    await res.body?.cancel();

    await stopServer();
  });

  // ── Validation ────────────────────────────────────────────────────────────

  test("200 when conversationKey is omitted (unfiltered subscription)", async () => {
    await startServer();

    const res = await fetch(eventsUrl(), { headers: AUTH_HEADERS });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await res.body?.cancel();

    await stopServer();
  });

  // ── Happy path ────────────────────────────────────────────────────────────

  test("stream receives a published assistant event", async () => {
    // Test the handler directly (bypassing HTTP) to avoid chunked-transfer
    // buffering in Bun's loopback SSE implementation. The HTTP auth and
    // routing are already covered by other test files; here we focus on the
    // SSE subscription logic and frame delivery.
    const { conversationId } = getOrCreateConversation("sse-happy-path");

    const ac = new AbortController();

    const { handleSubscribeAssistantEvents } =
      await import("../runtime/routes/events-routes.js");
    const stream = await handleSubscribeAssistantEvents({
      queryParams: { conversationKey: "sse-happy-path" },
      abortSignal: ac.signal,
    });

    // start() is called synchronously during ReadableStream construction, so the
    // hub subscription is already registered before we publish.
    const event = buildAssistantEvent(
      { type: "message_complete" },
      conversationId,
    );
    await assistantEventHub.publish(event);

    // Read the first frame directly from the stream.
    const reader = stream.getReader();

    // The first chunk is the immediate heartbeat comment enqueued in start().
    const initial = await reader.read();
    expect(initial.done).toBe(false);
    expect(new TextDecoder().decode(initial.value)).toBe(": heartbeat\n\n");

    // The second chunk is the actual assistant event.
    const { value, done } = await reader.read();
    ac.abort();

    expect(done).toBe(false);
    const frame = new TextDecoder().decode(value);
    expect(frame).toContain("event: assistant_event");
    expect(frame).toContain(`"conversationId":"${conversationId}"`);
    expect(frame).toContain('"type":"message_complete"');
  });

  // ── Unfiltered subscription ──────────────────────────────────────────────

  test("streams all events when conversationKey is omitted", async () => {
    // Subscribe without a conversationKey — should receive events from any conversation.
    const ac = new AbortController();

    const { AssistantEventHub } =
      await import("../runtime/assistant-event-hub.js");
    const testHub = new AssistantEventHub();

    const { handleSubscribeAssistantEvents } =
      await import("../runtime/routes/events-routes.js");
    const stream = await handleSubscribeAssistantEvents(
      { abortSignal: ac.signal },
      { hub: testHub },
    );

    const reader = stream.getReader();

    // Consume the initial heartbeat.
    const heartbeat = await reader.read();
    expect(heartbeat.done).toBe(false);
    expect(new TextDecoder().decode(heartbeat.value)).toBe(": heartbeat\n\n");

    // Publish events with two different conversationIds.
    const eventA = buildAssistantEvent(
      { type: "message_complete" },
      "conversation-aaa",
    );
    const eventB = buildAssistantEvent(
      { type: "message_complete" },
      "conversation-bbb",
    );
    await testHub.publish(eventA);
    await testHub.publish(eventB);

    // Read both frames from the stream.
    const frameA = await reader.read();
    expect(frameA.done).toBe(false);
    const textA = new TextDecoder().decode(frameA.value);
    expect(textA).toContain("conversation-aaa");

    const frameB = await reader.read();
    expect(frameB.done).toBe(false);
    const textB = new TextDecoder().decode(frameB.value);
    expect(textB).toContain("conversation-bbb");

    ac.abort();
  });
});
