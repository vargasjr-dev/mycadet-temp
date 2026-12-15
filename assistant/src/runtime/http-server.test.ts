import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { resolveLocalTrustVerdict } from "../__tests__/helpers/channel-test-adapter.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { seedContactChannel } from "../__tests__/helpers/seed-contact-channel.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import type { AssistantEvent } from "../api/index.js";
import type { Conversation } from "../daemon/conversation.js";
import {
  linkAttachmentToMessage,
  uploadAttachment,
} from "../persistence/attachments-store.js";
import {
  batchSetConversationPlacement,
  createConversation,
  updateConversationTitle,
} from "../persistence/conversation-crud.js";
import { getOrCreateConversation } from "../persistence/conversation-key-store.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { rawRun, resetTestTables } from "../persistence/raw-query.js";
import { AssistantEventHub } from "./assistant-event-hub.js";
import { RuntimeHttpServer } from "./http-server.js";
import * as pendingInteractions from "./pending-interactions.js";

/**
 * HTTP-layer integration tests for the standalone approval endpoints.
 *
 * Tests POST /v1/confirm, POST /v1/secret, and POST /v1/trust-rules
 * through RuntimeHttpServer with pending-interactions tracking.
 */

const acceptedResponseSchema = z.looseObject({ accepted: z.boolean() });
const optionalErrorResponseSchema = z.looseObject({
  error: z.looseObject({ message: z.string().optional() }).optional(),
});

process.env.DISABLE_HTTP_AUTH = "true";

// Mock the trust store so addRule doesn't touch disk or require full config.
// Track calls to addRule so tests can verify canonicalization.
const addRuleCalls: Array<{
  tool: string;
  pattern: string;
  scope: string;
  decision: string;
  priority?: number;
  options?: { executionTarget?: string };
}> = [];

// ---------------------------------------------------------------------------
// Module mocks for direct-import deps used by conversation-routes ROUTES
// ---------------------------------------------------------------------------
let _conversationFactory: (() => Conversation) | undefined;

mock.module("../daemon/conversation-registry.js", () => ({
  findConversation: () => {
    // Return the current test session for any conversation ID lookup.
    if (!_conversationFactory) {
      return undefined;
    }
    return _conversationFactory();
  },
}));

mock.module("../daemon/conversation-store.js", () => ({
  getOrCreateConversation: async () => {
    if (!_conversationFactory) {
      throw new Error("_conversationFactory not set in test");
    }
    return _conversationFactory();
  },
}));
mock.module("../daemon/approval-generators.js", () => ({
  createApprovalCopyGenerator: () => undefined,
  createApprovalConversationGenerator: () => undefined,
}));

// The inbound handler imports processMessage directly — stub it so it doesn't
// attempt to spin up an LLM turn. The background dispatch is fire-and-forget;
// tests only assert on the synchronous HTTP response.
mock.module("../daemon/process-message.js", () => ({
  resolveTurnChannel: () => "whatsapp",
  resolveTurnInterface: () => "whatsapp",
  prepareConversationForMessage: async () => ({}),
  processMessage: async () => ({ messageId: `mock-msg-${Date.now()}` }),
  processMessageInBackground: async () => ({ messageId: "mock-bg" }),
}));

import * as conversationStore from "../persistence/conversation-crud.js";
import * as deliveryChannels from "../persistence/delivery-channels.js";

// Tests call addMessage without skipIndexing — keep memory indexing off so no
// background memory work runs against the test DB.
setConfig("memory", { enabled: false, v2: { enabled: false } });

afterAll(() => {
  resetDbForTesting();
});

await initializeDb();

// ---------------------------------------------------------------------------
// Conversation helpers
// ---------------------------------------------------------------------------

function makeIdleSession(opts?: {
  onConfirmation?: (requestId: string, decision: string) => void;
  onSecret?: (requestId: string, value?: string, delivery?: string) => void;
}): Conversation {
  let processing = false;
  return asConversation({
    isProcessing: () => processing,
    persistUserMessage: async (options: { requestId?: string }) => {
      processing = true;
      return { id: options.requestId ?? "msg-1", deduplicated: false };
    },
    setChannelCapabilities: () => {},
    setAssistantId: () => {},
    setTrustContext: () => {},
    setCommandIntent: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    ensureActorScopedHistory: async () => {},
    getMessages: () => [],
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    replayActivityState: () => {},
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    enqueueMessage: () => ({ queued: false, requestId: "noop" }),
    hasAnyPendingConfirmation: () => false,
    runAgentLoop: async (
      _content: string,
      _messageId: string,
      options?: { onEvent?: (msg: AssistantEvent) => void },
    ) => {
      const onEvent = options?.onEvent ?? (() => {});
      onEvent({ type: "assistant_text_delta", text: "Hello!" });
      onEvent({ type: "message_complete", conversationId: "test-session" });
      processing = false;
    },
    handleConfirmationResponse: (requestId: string, decision: string) => {
      // Simulate PermissionPrompter.resolveConfirmation(): prompter owns deregistration.
      pendingInteractions.resolvePendingInteraction(requestId);
      opts?.onConfirmation?.(requestId, decision);
    },
    hasPendingSecret: () => true,
    handleSecretResponse: (
      requestId: string,
      value?: string,
      delivery?: string,
    ) => {
      // Simulate SecretPrompter.resolveSecret(): prompter owns deregistration.
      pendingInteractions.resolvePendingInteraction(requestId);
      opts?.onSecret?.(requestId, value, delivery);
    },
  });
}

/**
 * Conversation whose agent loop emits a confirmation_request. The mock
 * self-registers in pendingInteractions (as PermissionPrompter.prompt() does)
 * so the /v1/confirm endpoint can route the response.
 */
function makeConfirmationEmittingSession(opts?: {
  onConfirmation?: (requestId: string, decision: string) => void;
  confirmRequestId?: string;
  toolName?: string;
}): Conversation {
  let processing = false;
  const reqId = opts?.confirmRequestId ?? "confirm-req-1";
  const tool = opts?.toolName ?? "shell_command";
  return asConversation({
    isProcessing: () => processing,
    persistUserMessage: async (options: { requestId?: string }) => {
      processing = true;
      return { id: options.requestId ?? "msg-1", deduplicated: false };
    },
    setChannelCapabilities: () => {},
    setAssistantId: () => {},
    setTrustContext: () => {},
    setCommandIntent: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    ensureActorScopedHistory: async () => {},
    getMessages: () => [],
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    replayActivityState: () => {},
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    enqueueMessage: () => ({ queued: false, requestId: "noop" }),
    hasAnyPendingConfirmation: () => false,
    runAgentLoop: async (
      _content: string,
      _messageId: string,
      options?: { onEvent?: (msg: AssistantEvent) => void },
    ) => {
      const onEvent = options?.onEvent ?? (() => {});
      // Simulate PermissionPrompter.prompt(): self-register in pendingInteractions
      // before emitting the SSE event (registration no longer happens via broadcastMessage).
      pendingInteractions.register(reqId, {
        conversationId: "conv-auto",
        kind: "confirmation",
        confirmationDetails: {
          toolName: tool,
          input: { command: "ls" },
          riskLevel: "medium",
          allowlistOptions: [
            {
              label: "Allow ls",
              description: "Allow ls command",
              pattern: "ls",
            },
          ],
          scopeOptions: [{ label: "This conversation", scope: "session" }],
          persistentDecisionsAllowed: true,
        },
      });
      onEvent({
        type: "confirmation_request",
        requestId: reqId,
        conversationId: "conv-auto",
        toolName: tool,
        input: { command: "ls" },
        riskLevel: "medium",
        allowlistOptions: [
          { label: "Allow ls", description: "Allow ls command", pattern: "ls" },
        ],
        scopeOptions: [{ label: "This conversation", scope: "session" }],
        persistentDecisionsAllowed: true,
      });
      // Hang to simulate waiting for decision
      await new Promise<void>(() => {});
    },
    handleConfirmationResponse: (requestId: string, decision: string) => {
      // Simulate PermissionPrompter.resolveConfirmation(): prompter owns deregistration.
      pendingInteractions.resolvePendingInteraction(requestId);
      opts?.onConfirmation?.(requestId, decision);
    },
    handleSecretResponse: () => {},
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// This suite mocks isHttpAuthDisabled() to true, so a request carrying no
// bearer authenticates through the dev bypass. A bearer that is present is
// verified against the signing key, which these tests do not set up.
const AUTH_HEADERS: Record<string, string> = {};

describe("standalone approval endpoints — HTTP layer", () => {
  let server: RuntimeHttpServer;
  let port: number;
  let _eventHub: AssistantEventHub;

  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    db.run("DELETE FROM conversation_keys");
    pendingInteractions.clear();
    addRuleCalls.length = 0;
    _eventHub = new AssistantEventHub();
  });

  async function startServer(
    conversationFactory: () => Conversation,
  ): Promise<void> {
    _conversationFactory = conversationFactory;
    port = 20000 + Math.floor(Math.random() * 1000);
    server = new RuntimeHttpServer({
      port,
    });
    await server.start();
  }

  async function stopServer(): Promise<void> {
    _conversationFactory = undefined;
    await server?.stop();
  }

  function url(path: string): string {
    return `http://127.0.0.1:${port}/v1/${path}`;
  }

  // ── POST /v1/confirm ─────────────────────────────────────────────────

  describe("POST /v1/confirm", () => {
    test("resolves a pending confirmation by requestId", async () => {
      let confirmedRequestId: string | undefined;
      let confirmedDecision: string | undefined;

      const session = makeIdleSession({
        onConfirmation: (reqId, dec) => {
          confirmedRequestId = reqId;
          confirmedDecision = dec;
        },
      });

      await startServer(() => session);

      // Manually register a pending interaction
      pendingInteractions.register("req-abc", {
        conversationId: "conv-1",
        kind: "confirmation",
        confirmationDetails: {
          toolName: "shell_command",
          input: { command: "ls" },
          riskLevel: "medium",
          allowlistOptions: [],
          scopeOptions: [],
        },
      });

      const res = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "req-abc", decision: "allow" }),
      });
      const body = acceptedResponseSchema.parse(await res.json());

      expect(res.status).toBe(200);
      expect(body.accepted).toBe(true);
      expect(confirmedRequestId).toBe("req-abc");
      expect(confirmedDecision).toBe("allow");

      // Interaction should be removed after resolution
      expect(pendingInteractions.get("req-abc")).toBeUndefined();

      await stopServer();
    });

    test("returns 404 for unknown requestId", async () => {
      await startServer(() => makeIdleSession());

      const res = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "nonexistent", decision: "allow" }),
      });

      expect(res.status).toBe(404);

      await stopServer();
    });

    test("returns 404 for already-resolved requestId", async () => {
      const session = makeIdleSession();
      await startServer(() => session);

      pendingInteractions.register("req-once", {
        conversationId: "conv-1",
        kind: "confirmation",
      });

      // First resolution succeeds
      const res1 = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "req-once", decision: "allow" }),
      });
      expect(res1.status).toBe(200);

      // Second resolution fails (already consumed)
      const res2 = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "req-once", decision: "deny" }),
      });
      expect(res2.status).toBe(404);

      await stopServer();
    });

    test("returns 400 for missing requestId", async () => {
      await startServer(() => makeIdleSession());

      const res = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ decision: "allow" }),
      });

      expect(res.status).toBe(400);

      await stopServer();
    });

    test("returns 400 for invalid decision", async () => {
      const session = makeIdleSession();
      await startServer(() => session);

      pendingInteractions.register("req-1", {
        conversationId: "conv-1",
        kind: "confirmation",
        confirmationDetails: {
          toolName: "shell_command",
          input: { command: "ls" },
          riskLevel: "medium",
          allowlistOptions: [],
          scopeOptions: [],
        },
      });

      const res = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "req-1", decision: "maybe" }),
      });

      expect(res.status).toBe(400);

      await stopServer();
    });

    test("rejects temporal approval decisions (allow_10m is not a valid verb)", async () => {
      let confirmedDecision: string | undefined;

      const session = makeIdleSession({
        onConfirmation: (_reqId, dec) => {
          confirmedDecision = dec;
        },
      });

      await startServer(() => session);

      pendingInteractions.register("req-host-access", {
        conversationId: "conv-1",
        kind: "confirmation",
        confirmationDetails: {
          toolName: "host_bash",
          input: { command: "ls" },
          riskLevel: "medium",
          allowlistOptions: [],
          scopeOptions: [],
        },
      });

      const res = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "req-host-access",
          decision: "allow_10m",
        }),
      });
      const body = optionalErrorResponseSchema.parse(await res.json());

      // In PR3, temporal decisions (allow_10m) are no longer valid — only allow/deny
      // are accepted. The canonicalizeConfirmDecision function returns null for temporal
      // decisions, resulting in a 400 before the host-access-specific check.
      expect(res.status).toBe(400);
      expect(body.error?.message).toContain("resolve to allow or deny");
      expect(confirmedDecision).toBeUndefined();
      expect(pendingInteractions.get("req-host-access")).toBeDefined();

      await stopServer();
    });

    test("rejects legacy approval verbs (only allow/deny are accepted)", async () => {
      const session = makeIdleSession();
      await startServer(() => session);

      pendingInteractions.register("req-v2-invalid", {
        conversationId: "conv-1",
        kind: "confirmation",
        confirmationDetails: {
          toolName: "shell_command",
          input: { command: "ls" },
          riskLevel: "medium",
          allowlistOptions: [],
          scopeOptions: [],
        },
      });

      const res = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "req-v2-invalid",
          decision: "allow_10m",
        }),
      });
      const body = optionalErrorResponseSchema.parse(await res.json());

      expect(res.status).toBe(400);
      expect(body.error?.message).toContain("resolve to allow or deny");
      expect(pendingInteractions.get("req-v2-invalid")).toBeDefined();

      await stopServer();
    });
  });

  // ── POST /v1/secret ──────────────────────────────────────────────────

  describe("POST /v1/secret", () => {
    test("resolves a pending secret request by requestId", async () => {
      let secretRequestId: string | undefined;
      let secretValue: string | undefined;
      let secretDelivery: string | undefined;

      const session = makeIdleSession({
        onSecret: (reqId, val, del) => {
          secretRequestId = reqId;
          secretValue = val;
          secretDelivery = del;
        },
      });

      await startServer(() => session);

      pendingInteractions.register("secret-req-1", {
        conversationId: "conv-1",
        kind: "secret",
      });

      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "secret-req-1",
          value: "my-secret-key",
          delivery: "store",
        }),
      });
      const body = acceptedResponseSchema.parse(await res.json());

      expect(res.status).toBe(200);
      expect(body.accepted).toBe(true);
      expect(secretRequestId).toBe("secret-req-1");
      expect(secretValue).toBe("my-secret-key");
      expect(secretDelivery).toBe("store");

      // Interaction should be removed after resolution
      expect(pendingInteractions.get("secret-req-1")).toBeUndefined();

      await stopServer();
    });

    test("resolves a conversation-less secret request via its resolver", async () => {
      /**
       * The CLI `credentials prompt` command registers a conversation-less
       * secret interaction whose resolver lives in pendingInteractions. POST
       * /v1/secret must drive that resolver directly — with no owning
       * conversation — so the standalone prompt completes instead of only
       * timing out.
       */
      // GIVEN a running server
      await startServer(() => makeIdleSession());

      // AND a conversation-less secret interaction whose resolver is captured
      let resolved: unknown;
      pendingInteractions.register("standalone-secret-1", {
        kind: "secret",
        rpcResolve: (value: unknown) => {
          resolved = value;
        },
      });

      // WHEN the secret is submitted for that requestId
      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "standalone-secret-1",
          value: "cli-secret-value",
          delivery: "store",
        }),
      });
      const body = acceptedResponseSchema.parse(await res.json());

      // THEN the request is accepted
      expect(res.status).toBe(200);
      expect(body.accepted).toBe(true);

      // AND the standalone resolver receives the value and delivery
      expect(resolved).toEqual({
        value: "cli-secret-value",
        delivery: "store",
      });

      // AND the interaction is removed after resolution
      expect(pendingInteractions.get("standalone-secret-1")).toBeUndefined();

      await stopServer();
    });

    test("returns 404 for unknown requestId", async () => {
      await startServer(() => makeIdleSession());

      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "nonexistent", value: "test" }),
      });

      expect(res.status).toBe(404);

      await stopServer();
    });

    test("returns 400 for missing requestId", async () => {
      await startServer(() => makeIdleSession());

      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ value: "test" }),
      });

      expect(res.status).toBe(400);

      await stopServer();
    });

    test("returns 400 for invalid delivery", async () => {
      await startServer(() => makeIdleSession());

      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "req-1",
          value: "test",
          delivery: "invalid",
        }),
      });

      expect(res.status).toBe(400);

      await stopServer();
    });

    test("cancels a secret request when value is omitted", async () => {
      let secretRequestId: string | undefined;
      let secretValue: string | undefined;

      const session = makeIdleSession({
        onSecret: (reqId, val) => {
          secretRequestId = reqId;
          secretValue = val;
        },
      });

      await startServer(() => session);

      pendingInteractions.register("secret-cancel-1", {
        conversationId: "conv-1",
        kind: "secret",
      });

      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "secret-cancel-1" }),
      });
      const body = acceptedResponseSchema.parse(await res.json());

      expect(res.status).toBe(200);
      expect(body.accepted).toBe(true);
      expect(secretRequestId).toBe("secret-cancel-1");
      expect(secretValue).toBeUndefined();
      expect(pendingInteractions.get("secret-cancel-1")).toBeUndefined();

      await stopServer();
    });

    test('legacy delivery "none" cancels the request without 400', async () => {
      let secretRequestId: string | undefined;
      let secretValue: string | undefined;
      let secretDelivery: string | undefined;

      const session = makeIdleSession({
        onSecret: (reqId, val, del) => {
          secretRequestId = reqId;
          secretValue = val;
          secretDelivery = del;
        },
      });

      await startServer(() => session);

      pendingInteractions.register("secret-legacy-cancel-1", {
        conversationId: "conv-1",
        kind: "secret",
      });

      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "secret-legacy-cancel-1",
          value: "ignored-by-cancel",
          delivery: "none",
        }),
      });
      const body = acceptedResponseSchema.parse(await res.json());

      expect(res.status).toBe(200);
      expect(body.accepted).toBe(true);
      expect(secretRequestId).toBe("secret-legacy-cancel-1");
      // delivery "none" normalizes to the cancellation path: value/delivery dropped.
      expect(secretValue).toBeUndefined();
      expect(secretDelivery).toBeUndefined();
      expect(pendingInteractions.get("secret-legacy-cancel-1")).toBeUndefined();

      await stopServer();
    });

    test("rejects a non-secret requestId without consuming it", async () => {
      /**
       * /v1/secret only settles secret prompts. A confirmation (or any other
       * interaction kind) posted here from stale client state must be rejected
       * so its real approval endpoint still finds an intact pending interaction
       * rather than one consumed and resolved with a SecretPromptResult.
       */
      // GIVEN a running server
      await startServer(() => makeIdleSession());

      // AND a pending confirmation interaction whose resolver would be corrupted
      let resolverCalled = false;
      pendingInteractions.register("confirm-not-secret", {
        conversationId: "conv-1",
        kind: "confirmation",
        rpcResolve: () => {
          resolverCalled = true;
        },
      });

      // WHEN that confirmation's requestId is posted to /v1/secret
      const res = await fetch(url("secret"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          requestId: "confirm-not-secret",
          value: "leaked",
          delivery: "store",
        }),
      });

      // THEN the request is rejected
      expect(res.status).toBe(404);

      // AND the confirmation interaction is left intact and unresolved
      expect(pendingInteractions.get("confirm-not-secret")).toBeDefined();
      expect(resolverCalled).toBe(false);

      await stopServer();
    });
  });

  // ── POST /v1/trust-rules ─────────────────────────────────────────────

  // ── Hub publisher integration ────────────────────────────────────────

  describe("full round-trip: emit → register → confirm", () => {
    test("confirmation_request: self-registered interaction resolves via /v1/confirm", async () => {
      const confirmReceived: Array<{
        requestId: string;
        decision: string;
      }> = [];

      const session = makeConfirmationEmittingSession({
        confirmRequestId: "auto-req-1",
        toolName: "shell_command",
        onConfirmation: (reqId, dec) => {
          confirmReceived.push({ requestId: reqId, decision: dec });
        },
      });

      await startServer(() => session);

      // Send a message that triggers a confirmation_request
      const res = await fetch(url("messages"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({
          conversationKey: "conv-auto",
          content: "Run ls",
          sourceChannel: "cadet",
          interface: "macos",
        }),
      });
      expect(res.status).toBe(202);

      // Wait for the agent loop to emit the confirmation_request
      await new Promise((r) => setTimeout(r, 100));

      // The pending interaction should have been auto-registered
      const interaction = pendingInteractions.get("auto-req-1");
      expect(interaction).toBeDefined();
      expect(interaction!.kind).toBe("confirmation");
      expect(interaction!.confirmationDetails?.toolName).toBe("shell_command");

      // Now resolve it via the confirm endpoint
      const confirmRes = await fetch(url("confirm"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
        body: JSON.stringify({ requestId: "auto-req-1", decision: "allow" }),
      });
      expect(confirmRes.status).toBe(200);

      expect(confirmReceived).toHaveLength(1);
      expect(confirmReceived[0].requestId).toBe("auto-req-1");
      expect(confirmReceived[0].decision).toBe("allow");

      await stopServer();
    });
  });

  // ── GET /v1/pending-interactions ─────────────────────────────────────

  describe("GET /v1/pending-interactions", () => {
    test("returns full secret prompt metadata for a registered secret", async () => {
      const session = makeIdleSession();
      await startServer(() => session);

      pendingInteractions.register("secret-meta-1", {
        conversationId: "conv-meta",
        kind: "secret",
        secretDetails: {
          service: "github",
          field: "token",
          label: "GitHub Token",
          description: "Personal access token",
          placeholder: "ghp_...",
          purpose: "Push commits",
          allowedTools: ["git_push"],
          allowedDomains: ["github.com"],
          allowOneTimeSend: true,
        },
      });

      const res = await fetch(
        url("pending-interactions?conversationId=conv-meta"),
        {
          method: "GET",
          headers: { ...AUTH_HEADERS },
        },
      );
      const body = z
        .looseObject({ pendingSecret: z.union([jsonObjectSchema, z.null()]) })
        .parse(await res.json());

      expect(res.status).toBe(200);
      expect(body.pendingSecret).toEqual({
        requestId: "secret-meta-1",
        service: "github",
        field: "token",
        label: "GitHub Token",
        description: "Personal access token",
        placeholder: "ghp_...",
        purpose: "Push commits",
        allowedTools: ["git_push"],
        allowedDomains: ["github.com"],
        allowOneTimeSend: true,
      });

      await stopServer();
    });
  });

  // ── getByConversation ────────────────────────────────────────────────

  describe("getByConversation", () => {
    test("returns all pending interactions for a conversation", async () => {
      const session = makeIdleSession();
      await startServer(() => session);

      pendingInteractions.register("req-a", {
        conversationId: "conv-x",
        kind: "confirmation",
      });
      pendingInteractions.register("req-b", {
        conversationId: "conv-x",
        kind: "secret",
      });
      pendingInteractions.register("req-c", {
        conversationId: "conv-y",
        kind: "confirmation",
      });

      const results = pendingInteractions.getByConversation("conv-x");
      expect(results).toHaveLength(2);
      expect(results.map((r) => r.requestId).sort()).toEqual([
        "req-a",
        "req-b",
      ]);

      const resultsY = pendingInteractions.getByConversation("conv-y");
      expect(resultsY).toHaveLength(1);
      expect(resultsY[0].requestId).toBe("req-c");

      const resultsZ = pendingInteractions.getByConversation("conv-z");
      expect(resultsZ).toHaveLength(0);

      await stopServer();
    });
  });
});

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

describe("Runtime attachment metadata", () => {
  let server: RuntimeHttpServer;
  let port: number;

  beforeEach(async () => {
    const db = getDb();
    db.run("DELETE FROM message_attachments");
    db.run("DELETE FROM attachments");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    db.run("DELETE FROM conversation_keys");

    // Use a random port to avoid conflicts
    port = 17000 + Math.floor(Math.random() * 1000);
    server = new RuntimeHttpServer({ port });
    await server.start();
  });

  afterEach(async () => {
    await server?.stop();
  });

  afterAll(async () => {
    await server?.stop();
  });

  test("GET /messages includes attachment metadata for assistant messages", async () => {
    const conversationKey = "test-conv-1";

    // Set up conversation and messages using "self" as the assistantId
    const mapping = getOrCreateConversation(conversationKey);
    await conversationStore.addMessage(mapping.conversationId, "user", "Hello");
    const assistantMsg = await conversationStore.addMessage(
      mapping.conversationId,
      "assistant",
      JSON.stringify([{ type: "text", text: "Here is a chart" }]),
    );

    // Upload and link an attachment using "self" as the assistantId
    const stored = await uploadAttachment("chart.png", "image/png", "iVBORw==");
    linkAttachmentToMessage(assistantMsg.id, stored.id, 0);

    const res = await fetch(
      `http://127.0.0.1:${port}/v1/messages?conversationKey=${conversationKey}`,
      { headers: AUTH_HEADERS },
    );
    const body = z
      .looseObject({
        messages: z.array(
          z.looseObject({
            role: z.string(),
            attachments: z.array(
              z.looseObject({
                id: z.string(),
                filename: z.string(),
                mimeType: z.string(),
                sizeBytes: z.number(),
                kind: z.string(),
              }),
            ),
          }),
        ),
      })
      .parse(await res.json());

    expect(res.status).toBe(200);

    // Find the assistant message
    const aMsg = body.messages.find((m) => m.role === "assistant");
    expect(aMsg).toBeDefined();
    expect(aMsg!.attachments).toHaveLength(1);
    expect(aMsg!.attachments[0].id).toBe(stored.id);
    expect(aMsg!.attachments[0].filename).toBe("chart.png");
    expect(aMsg!.attachments[0].mimeType).toBe("image/png");
    expect(aMsg!.attachments[0].kind).toBe("image");
    expect(aMsg!.attachments[0].sizeBytes).toBeGreaterThan(0);

    // User message should have empty attachments
    const uMsg = body.messages.find((m) => m.role === "user");
    expect(uMsg).toBeDefined();
    expect(uMsg!.attachments).toEqual([]);
  });

  test("GET /messages returns empty attachments when none linked", async () => {
    const conversationKey = "test-conv-2";

    const mapping = getOrCreateConversation(conversationKey);
    await conversationStore.addMessage(mapping.conversationId, "user", "Hello");
    await conversationStore.addMessage(
      mapping.conversationId,
      "assistant",
      JSON.stringify([{ type: "text", text: "No attachments here" }]),
    );

    const res = await fetch(
      `http://127.0.0.1:${port}/v1/messages?conversationKey=${conversationKey}`,
      { headers: AUTH_HEADERS },
    );
    const body = z
      .looseObject({
        messages: z.array(
          z.looseObject({
            role: z.string(),
            attachments: z.array(z.unknown()),
          }),
        ),
      })
      .parse(await res.json());

    expect(res.status).toBe(200);
    const aMsg = body.messages.find((m) => m.role === "assistant");
    expect(aMsg).toBeDefined();
    expect(aMsg!.attachments).toEqual([]);
  });

  test("GET /attachments/:id returns attachment with payload", async () => {
    const stored = await uploadAttachment(
      "report.pdf",
      "application/pdf",
      "JVBERA==",
    );

    const res = await fetch(
      `http://127.0.0.1:${port}/v1/attachments/${stored.id}`,
      { headers: AUTH_HEADERS },
    );
    const body = z
      .looseObject({
        id: z.string(),
        filename: z.string(),
        mimeType: z.string(),
        sizeBytes: z.number(),
        kind: z.string(),
        data: z.string(),
      })
      .parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.id).toBe(stored.id);
    expect(body.filename).toBe("report.pdf");
    expect(body.mimeType).toBe("application/pdf");
    expect(body.kind).toBe("document");
    expect(body.data).toBe("JVBERA==");
    expect(body.sizeBytes).toBeGreaterThan(0);
  });

  test('GET /attachments/:id returns attachment stored under "self"', async () => {
    const stored = await uploadAttachment(
      "shared.txt",
      "text/plain",
      "c2hhcmVk",
    );

    const res = await fetch(
      `http://127.0.0.1:${port}/v1/attachments/${stored.id}`,
      { headers: AUTH_HEADERS },
    );
    const body = z
      .looseObject({ id: z.string(), filename: z.string() })
      .parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.id).toBe(stored.id);
    expect(body.filename).toBe("shared.txt");
  });

  test("GET /attachments/:id returns 404 for nonexistent attachment", async () => {
    const res = await fetch(
      `http://127.0.0.1:${port}/v1/attachments/nonexistent-id`,
      { headers: AUTH_HEADERS },
    );
    const body = z
      .looseObject({
        error: z.looseObject({
          message: z.string(),
          code: z.string().optional(),
        }),
      })
      .parse(await res.json());

    expect(res.status).toBe(404);
    expect(body.error.message).toBe("Attachment not found");
  });
});

describe("WhatsApp channel ingress attachment resolution", () => {
  const WHATSAPP_USER_ID = "whatsapp-user-123";
  let ingressServer: RuntimeHttpServer;
  let ingressPort: number;

  function resetIngressTables(): void {
    resetTestTables(
      "message_attachments",
      "attachments",
      "channel_inbound_events",
      "message_runs",
      "messages",
      "conversations",
      "conversation_keys",
      "contact_channels",
      "contacts",
    );
    deliveryChannels.resetAllRunDeliveryClaims();
    pendingInteractions.clear();
  }

  function ensureWhatsAppContact(): void {
    seedContactChannel({
      sourceChannel: "whatsapp",
      externalUserId: WHATSAPP_USER_ID,
      displayName: "WhatsApp Test User",
      status: "active",
      policy: "allow",
    });
  }

  function makeInboundBody(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    // Mirror the gateway: stamp a trust verdict from the local contact store so
    // the daemon's fail-closed ACL stage admits the request to attachment logic.
    const trustVerdict = resolveLocalTrustVerdict({
      channelType: "whatsapp",
      actorExternalId: WHATSAPP_USER_ID,
    });
    return {
      sourceChannel: "whatsapp",
      interface: "whatsapp",
      conversationExternalId: "whatsapp-chat-1",
      actorExternalId: WHATSAPP_USER_ID,
      externalMessageId: `wa-msg-${Date.now()}-${Math.random()}`,
      content: "Check these attachments",
      replyCallbackUrl: "https://gateway.test/deliver",
      sourceMetadata: { trustVerdict },
      ...overrides,
    };
  }

  // Create a real message in the DB so the background dispatch's
  // linkMessage(eventId, userMessageId) FK constraint is satisfied.
  const noopProcessMessage = mock(
    async (conversationId: string, content: string) => {
      const msg = await conversationStore.addMessage(
        conversationId,
        "user",
        content,
      );
      return { messageId: msg.id };
    },
  );

  beforeEach(async () => {
    resetIngressTables();
    ensureWhatsAppContact();
    noopProcessMessage.mockClear();

    ingressPort = 18000 + Math.floor(Math.random() * 1000);
    ingressServer = new RuntimeHttpServer({
      port: ingressPort,
    });
    await ingressServer.start();
  });

  afterEach(async () => {
    await ingressServer?.stop();
  });

  test("inbound handler accepts request with valid gateway-uploaded attachment IDs", async () => {
    // Simulate what the gateway does: upload attachments then forward the
    // inbound event with attachmentIds. The handler must resolve them.
    const img = await uploadAttachment(
      "whatsapp-photo.jpg",
      "image/jpeg",
      "/9j/4AAQ",
    );
    const doc = await uploadAttachment(
      "receipt.pdf",
      "application/pdf",
      "JVBERi0x",
    );

    const res = await fetch(
      `http://127.0.0.1:${ingressPort}/v1/channels/inbound`,
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify(
          makeInboundBody({ attachmentIds: [img.id, doc.id] }),
        ),
      },
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.accepted).toBe(true);
  });

  test("inbound handler rejects request when some attachment IDs are missing", async () => {
    // When the gateway fails to upload one attachment, the handler detects
    // the missing ID and returns a 400.
    const valid = await uploadAttachment("ok.jpg", "image/jpeg", "base64ok");

    const res = await fetch(
      `http://127.0.0.1:${ingressPort}/v1/channels/inbound`,
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify(
          makeInboundBody({
            attachmentIds: [valid.id, "nonexistent-whatsapp-att"],
          }),
        ),
      },
    );
    const body = z
      .looseObject({
        error: z
          .union([
            z.looseObject({
              code: z.string().optional(),
              message: z.string().optional(),
            }),
            z.string(),
          ])
          .optional(),
      })
      .parse(await res.json());

    expect(res.status).toBe(400);
    const errorMsg =
      typeof body.error === "string" ? body.error : (body.error?.message ?? "");
    expect(errorMsg).toContain("nonexistent-whatsapp-att");
  });

  test("inbound handler accepts attachment-only message with no text content", async () => {
    // WhatsApp allows sending images/documents without caption text.
    const img = await uploadAttachment("photo.jpg", "image/jpeg", "/9j/4AAQ");

    const res = await fetch(
      `http://127.0.0.1:${ingressPort}/v1/channels/inbound`,
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify(
          makeInboundBody({ content: "", attachmentIds: [img.id] }),
        ),
      },
    );
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.accepted).toBe(true);
  });
});
