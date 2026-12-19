import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { resolveLocalTrustVerdict } from "../__tests__/helpers/channel-test-adapter.js";
import { createGuardianBinding } from "../__tests__/helpers/create-guardian-binding.js";
import {
  bridgeState,
  gatewayGuardianRequestsStoreBridge,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { seedApp } from "../__tests__/helpers/seed-app.js";
import { seedContactChannel } from "../__tests__/helpers/seed-contact-channel.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import type { AssistantEvent, AssistantEventEnvelope } from "../api/index.js";
import { getAppDirPath } from "../apps/app-store.js";
import { __resetGuardianDeliveryCacheForTest } from "../contacts/guardian-delivery-reader.js";
import type { Conversation } from "../daemon/conversation.js";
import {
  getDbMigrationReadiness,
  setDbReady,
} from "../daemon/daemon-readiness.js";
import {
  beginShutdown,
  resetReadinessForTest,
} from "../daemon/daemon-readiness.js";
import { emitError } from "../daemon/startup-error.js";
import {
  linkAttachmentToMessage,
  uploadAttachment,
} from "../persistence/attachments-store.js";
import * as conversationStore from "../persistence/conversation-crud.js";
import {
  batchSetConversationPlacement,
  createConversation,
  updateConversationTitle,
} from "../persistence/conversation-crud.js";
import {
  getConversationByKey,
  getOrCreateConversation,
} from "../persistence/conversation-key-store.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import * as deliveryChannels from "../persistence/delivery-channels.js";
import { rawRun, resetTestTables } from "../persistence/raw-query.js";
import type { Message } from "../providers/types.js";
import { openBunWebSocket } from "../util/bun-websocket.js";
import {
  actorIdentityHeaders,
  gatewayIdentityHeaders,
  requireHttpAuth,
  upgradeHeaders,
  waitForClose,
} from "./__tests__/runtime-ws-test-utils.js";
import { AssistantEventHub } from "./assistant-event-hub.js";
import {
  RuntimeHttpServer,
  startRuntimeHttpServer,
  stopRuntimeHttpServer,
} from "./http-server.js";
import type { ApprovalConversationGenerator } from "./http-types.js";
import * as pendingInteractions from "./pending-interactions.js";
import { sendMessageResponseSchema } from "./routes/conversation-routes.js";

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
let _approvalGenerator: unknown;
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
  createApprovalConversationGenerator: () => _approvalGenerator,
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

/**
 * Tests for POST /v1/messages queue-if-busy behavior and hub publishing.
 *
 * Validates that:
 * - Messages are accepted (202) when the conversation is idle, with hub events published.
 * - Messages are queued (202, queued: true) when the conversation is busy, not 409.
 * - SSE subscribers receive events from messages sent via this endpoint.
 */

// ---------------------------------------------------------------------------
// Conversation helpers
// ---------------------------------------------------------------------------

/** Conversation that completes its agent loop quickly and emits a text delta + message_complete. */
function makeCompletingConversation(): Conversation {
  let processing = false;
  const messages: Message[] = [];
  return asConversation({
    isProcessing: () => processing,
    persistUserMessage: async (options: { requestId?: string }) => {
      processing = true;
      return { id: options.requestId ?? "msg-1", deduplicated: false };
    },
    setChannelCapabilities: () => {},
    setAssistantId: () => {},
    setTrustContext: () => {},
    setAuthContext: () => {},
    setCommandIntent: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    ensureActorScopedHistory: async () => {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    replayActivityState: () => {},
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    hasAnyPendingConfirmation: () => false,
    hasPendingConfirmation: () => false,
    denyAllPendingConfirmations: () => {},
    getQueueDepth: () => 0,
    enqueueMessage: () => ({ queued: false, requestId: "noop" }),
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
    handleConfirmationResponse: () => {},
    handleSecretResponse: () => {},
    getMessages: () => messages,
  });
}

/** Conversation that hangs forever in the agent loop (simulates a busy conversation). */
function makeHangingConversation(): Conversation {
  let processing = false;
  const messages: Message[] = [];
  const enqueuedMessages: Array<{
    content: string;
    onEvent?: (msg: AssistantEvent) => void;
    requestId?: string;
  }> = [];
  return asConversation({
    isProcessing: () => processing,
    persistUserMessage: async (options: { requestId?: string }) => {
      processing = true;
      return { id: options.requestId ?? "msg-1", deduplicated: false };
    },
    setChannelCapabilities: () => {},
    setAssistantId: () => {},
    setTrustContext: () => {},
    setAuthContext: () => {},
    setCommandIntent: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    ensureActorScopedHistory: async () => {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    replayActivityState: () => {},
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    hasAnyPendingConfirmation: () => false,
    hasPendingConfirmation: () => false,
    denyAllPendingConfirmations: () => {},
    getQueueDepth: () => enqueuedMessages.length,
    enqueueMessage: (options: {
      content: string;
      onEvent?: (msg: AssistantEvent) => void;
      requestId?: string;
    }) => {
      enqueuedMessages.push({
        content: options.content,
        onEvent: options.onEvent,
        requestId: options.requestId,
      });
      return {
        queued: true,
        requestId: options.requestId ?? "hanging-req",
      };
    },
    runAgentLoop: async () => {
      // Hang forever
      await new Promise<void>(() => {});
    },
    handleConfirmationResponse: () => {},
    handleSecretResponse: () => {},
    getMessages: () => messages,
    _enqueuedMessages: enqueuedMessages,
  });
}

function makePendingApprovalConversation(
  requestId: string,
  processing: boolean,
  options?: { queueDepth?: number },
): {
  conversation: Conversation;
  runAgentLoopMock: ReturnType<typeof mock>;
  enqueueMessageMock: ReturnType<typeof mock>;
  denyAllPendingConfirmationsMock: ReturnType<typeof mock>;
  handleConfirmationResponseMock: ReturnType<typeof mock>;
} {
  const queueDepth = options?.queueDepth ?? 0;
  const pending = new Set([requestId]);
  const messages: Message[] = [];
  const runAgentLoopMock = mock(async () => {});
  const enqueueMessageMock = mock(
    (options: { content: string; requestId?: string }) => ({
      queued: true,
      requestId: options.requestId ?? "queued-req",
    }),
  );
  const denyAllPendingConfirmationsMock = mock(() => {
    pending.clear();
  });
  const handleConfirmationResponseMock = mock((resolvedRequestId: string) => {
    pending.delete(resolvedRequestId);
  });

  const conversation = asConversation({
    isProcessing: () => processing,
    persistUserMessage: async (options: { requestId?: string }) => ({
      id: options.requestId ?? "msg-1",
      deduplicated: false,
    }),
    setChannelCapabilities: () => {},
    setAssistantId: () => {},
    trustContext: undefined,
    setTrustContext(this: { trustContext: unknown }, ctx: unknown) {
      this.trustContext = ctx;
    },
    setAuthContext: () => {},
    setCommandIntent: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    ensureActorScopedHistory: async () => {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    replayActivityState: () => {},
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    hasAnyPendingConfirmation: () => pending.size > 0,
    hasPendingConfirmation: (candidateRequestId: string) =>
      pending.has(candidateRequestId),
    denyAllPendingConfirmations: denyAllPendingConfirmationsMock,
    emitConfirmationStateChanged: () => {},
    emitActivityState: () => {},
    getQueueDepth: () => queueDepth,
    enqueueMessage: enqueueMessageMock,
    runAgentLoop: runAgentLoopMock,
    handleConfirmationResponse: handleConfirmationResponseMock,
    handleSecretResponse: () => {},
    getMessages: () => messages,
  });

  return {
    conversation,
    runAgentLoopMock,
    enqueueMessageMock,
    denyAllPendingConfirmationsMock,
    handleConfirmationResponseMock,
  };
}

// ---------------------------------------------------------------------------
// Tests

describe("POST /v1/messages — queue-if-busy and hub publishing", () => {
  beforeAll(() => {
    // The send path's ingress secret check reads `secretDetection`; keep it off so
    // the normal-text fixtures below flow through untouched. `memory` is disabled
    // to match the isolated route-level scope (no real indexing on this path).
    setConfig("secretDetection", { enabled: false });
    setConfig("memory", { enabled: false });

    // Dev-bypass resolves the real guardian principal, then runs the real
    // local-principal trust mapper against the gateway delivery read.
    mock.module("./local-actor-identity.js", () => ({
      findLocalGuardianPrincipalId: async () => "test-principal-id",
    }));

    // Mock the IPC transport rather than local-principal-trust.js so the sibling
    // resolver unit test (which mocks guardian-delivery-reader, not ipcCall) isn't
    // shadowed when both files run in one Bun process. resolve_guardian_delivery
    // returns a single active cadet guardian whose principal matches the
    // dev-bypass-resolved id; any other method throws so unexpected IPC surfaces.
    mock.module("../ipc/gateway-client.js", () => ({
      ipcCall: async (method: string) => {
        if (method === "resolve_guardian_delivery") {
          return {
            guardians: [
              {
                channelType: "cadet",
                contactId: "test-contact-id",
                principalId: "test-principal-id",
                address: "test-principal-id",
                externalChatId: "test-principal-id",
                status: "active",
              },
            ],
          };
        }
        throw new Error(`Unexpected ipcCall in test: ${method}`);
      },
    }));

    mock.module(
      "../channels/gateway-guardian-requests.js",
      () => gatewayGuardianRequestsStoreBridge,
    );
  });

  let server: RuntimeHttpServer;
  let port: number;
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    db.run("DELETE FROM conversation_keys");
    bridgeState.reset();
    db.run("DELETE FROM contact_channels");
    db.run("DELETE FROM contacts");
    pendingInteractions.clear();
    __resetGuardianDeliveryCacheForTest();

    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "dev-bypass",
      guardianDeliveryChatId: "cadet",
      guardianPrincipalId: "test-principal-id",
      verifiedVia: "test",
    });
  });

  afterEach(async () => {
    await server?.stop();
    _conversationFactory = undefined;
    _approvalGenerator = undefined;
  });

  async function startServer(
    conversationFactory: () => Conversation,
    options?: { approvalConversationGenerator?: ApprovalConversationGenerator },
  ): Promise<void> {
    _conversationFactory = conversationFactory;
    _approvalGenerator = options?.approvalConversationGenerator;
    server = new RuntimeHttpServer({
      port: 0,
    });
    await server.start();
    port = server.actualPort;
  }

  async function stopServer(): Promise<void> {
    await server?.stop();
    _conversationFactory = undefined;
    _approvalGenerator = undefined;
  }

  function messagesUrl(): string {
    return `http://127.0.0.1:${port}/v1/messages`;
  }

  // ── Idle conversation: immediate processing ─────────────────────────

  test("returns 202 with accepted: true and messageId when conversation is idle", async () => {
    await startServer(() => makeCompletingConversation());

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey: "conv-idle",
        content: "Hello",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    expect(typeof body.conversationId).toBe("string");
    expect(body.conversationId?.length).toBeGreaterThan(0);

    await stopServer();
  });

  test("publishes events to assistantEventHub when conversation is idle", async () => {
    const publishedEvents: AssistantEventEnvelope[] = [];

    await startServer(() => makeCompletingConversation());

    // Subscribe on the module-level singleton that the route handler publishes to
    const { assistantEventHub: routeEventHub } =
      await import("./assistant-event-hub.js");
    routeEventHub.subscribe({
      type: "process",
      callback: (event: AssistantEventEnvelope) => {
        publishedEvents.push(event);
      },
    });

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey: "conv-hub",
        content: "Hello hub",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res.status).toBe(202);

    // Wait for the async agent loop to complete and events to be published
    await new Promise((r) => setTimeout(r, 100));

    // Should have received assistant_text_delta and message_complete
    const types = publishedEvents.map((e) => e.message.type);
    expect(types).toContain("assistant_text_delta");
    expect(types).toContain("message_complete");

    await stopServer();
  });

  test("consumes explicit approval text when a single pending confirmation exists (idle)", async () => {
    const conversationKey = "conv-inline-idle";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-inline-idle";
    const {
      conversation,
      runAgentLoopMock,
      enqueueMessageMock,
      denyAllPendingConfirmationsMock,
      handleConfirmationResponseMock,
    } = makePendingApprovalConversation(requestId, false);

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "desktop",
      sourceChannel: "cadet",
      sourceConversationId: conversationId,
      toolName: "call_start",
      guardianPrincipalId: "test-principal-id",
      status: "pending",
      requestCode: "ABC123",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    await startServer(() => conversation);

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "yes",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    expect(body.queued).toBeUndefined();
    expect(handleConfirmationResponseMock).toHaveBeenCalledTimes(1);
    expect(denyAllPendingConfirmationsMock).toHaveBeenCalledTimes(0);
    expect(enqueueMessageMock).toHaveBeenCalledTimes(0);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(0);

    await stopServer();
  });

  test("consumes natural-language approval text when approval conversation generator is configured", async () => {
    const conversationKey = "conv-inline-nl";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-inline-nl";
    const {
      conversation,
      runAgentLoopMock,
      enqueueMessageMock,
      denyAllPendingConfirmationsMock,
      handleConfirmationResponseMock,
    } = makePendingApprovalConversation(requestId, false);

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "voice",
      sourceChannel: "slack",
      sourceConversationId: conversationId,
      toolName: "call_start",
      status: "pending",
      guardianPrincipalId: "test-principal-id",
      requestCode: "C0FFEE",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    const approvalConversationGenerator: ApprovalConversationGenerator = async (
      context,
    ) => ({
      disposition: "approve_once",
      replyText: "Approved.",
      targetRequestId: context.pendingApprovals[0]?.requestId,
    });

    await startServer(() => conversation, { approvalConversationGenerator });

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "sure let's do that",
        sourceChannel: "slack",
        interface: "slack",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    expect(body.queued).toBeUndefined();
    expect(handleConfirmationResponseMock).toHaveBeenCalledTimes(1);
    expect(denyAllPendingConfirmationsMock).toHaveBeenCalledTimes(0);
    expect(enqueueMessageMock).toHaveBeenCalledTimes(0);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(0);

    await stopServer();
  });

  test("consumes explicit approval text while busy instead of auto-denying and queueing", async () => {
    const conversationKey = "conv-inline-busy";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-inline-busy";
    const {
      conversation,
      runAgentLoopMock,
      enqueueMessageMock,
      denyAllPendingConfirmationsMock,
      handleConfirmationResponseMock,
    } = makePendingApprovalConversation(requestId, true);

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "desktop",
      sourceChannel: "cadet",
      sourceConversationId: conversationId,
      toolName: "call_start",
      status: "pending",
      guardianPrincipalId: "test-principal-id",
      requestCode: "DEF456",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    await startServer(() => conversation);

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "approve",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    expect(body.queued).toBeUndefined();
    expect(handleConfirmationResponseMock).toHaveBeenCalledTimes(1);
    expect(denyAllPendingConfirmationsMock).toHaveBeenCalledTimes(0);
    expect(enqueueMessageMock).toHaveBeenCalledTimes(0);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(0);

    await stopServer();
  });

  test("consumes explicit approval text while busy even when queue depth is non-zero", async () => {
    const conversationKey = "conv-inline-busy-queued";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-inline-busy-queued";
    const {
      conversation,
      runAgentLoopMock,
      enqueueMessageMock,
      denyAllPendingConfirmationsMock,
      handleConfirmationResponseMock,
    } = makePendingApprovalConversation(requestId, true, { queueDepth: 2 });

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "desktop",
      sourceChannel: "cadet",
      sourceConversationId: conversationId,
      toolName: "call_start",
      status: "pending",
      guardianPrincipalId: "test-principal-id",
      requestCode: "Q2D456",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    await startServer(() => conversation);

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "approve",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    expect(body.queued).toBeUndefined();
    expect(handleConfirmationResponseMock).toHaveBeenCalledTimes(1);
    expect(denyAllPendingConfirmationsMock).toHaveBeenCalledTimes(0);
    expect(enqueueMessageMock).toHaveBeenCalledTimes(0);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(0);

    await stopServer();
  });

  test("consumes explicit rejection text when a single pending confirmation exists (idle)", async () => {
    const conversationKey = "conv-inline-reject";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-inline-reject";
    const {
      conversation,
      runAgentLoopMock,
      enqueueMessageMock,
      denyAllPendingConfirmationsMock,
      handleConfirmationResponseMock,
    } = makePendingApprovalConversation(requestId, false);

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "desktop",
      sourceChannel: "cadet",
      sourceConversationId: conversationId,
      toolName: "call_start",
      status: "pending",
      guardianPrincipalId: "test-principal-id",
      requestCode: "GHI789",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    await startServer(() => conversation);

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "no",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    expect(body.queued).toBeUndefined();
    // Rejection still flows through handleConfirmationResponse (with reject action)
    expect(handleConfirmationResponseMock).toHaveBeenCalledTimes(1);
    expect(denyAllPendingConfirmationsMock).toHaveBeenCalledTimes(0);
    expect(enqueueMessageMock).toHaveBeenCalledTimes(0);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(0);

    await stopServer();
  });

  test("does not consume ambiguous text — falls through to normal message handling", async () => {
    const conversationKey = "conv-inline-ambiguous";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-inline-ambiguous";
    const { conversation, runAgentLoopMock } = makePendingApprovalConversation(
      requestId,
      false,
    );

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "desktop",
      sourceChannel: "cadet",
      sourceConversationId: conversationId,
      toolName: "call_start",
      status: "pending",
      guardianPrincipalId: "test-principal-id",
      requestCode: "JKL012",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    await startServer(() => conversation);

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "What is the weather today?",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body = sendMessageResponseSchema.parse(await res.json());

    // Ambiguous text should NOT be consumed — falls through to normal send path
    expect(res.status).toBe(202);
    expect(body.accepted).toBe(true);
    expect(body.messageId).toBeDefined();
    // The normal idle send path fires runAgentLoop
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);

    await stopServer();
  });

  // ── Busy conversation: queue-if-busy ────────────────────────────────

  test("returns 202 with queued: true when conversation is busy (not 409)", async () => {
    const conversation = makeHangingConversation();
    await startServer(() => conversation);

    // First message starts the agent loop and makes the conversation busy
    const res1 = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey: "conv-busy",
        content: "First",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res1.status).toBe(202);
    const body1 = sendMessageResponseSchema.parse(await res1.json());
    expect(body1.accepted).toBe(true);
    expect(body1.messageId).toBeDefined();

    // Wait for the agent loop to start
    await new Promise((r) => setTimeout(r, 30));

    // Second message should be queued, not rejected
    const res2 = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey: "conv-busy",
        content: "Second",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    const body2 = sendMessageResponseSchema.parse(await res2.json());

    expect(res2.status).toBe(202);
    expect(body2.accepted).toBe(true);
    expect(body2.queued).toBe(true);
    expect(typeof body2.conversationId).toBe("string");
    expect(body2.conversationId?.length).toBeGreaterThan(0);

    await stopServer();
  });

  // ── Validation ──────────────────────────────────────────────────────

  test("returns 400 when sourceChannel is missing", async () => {
    await startServer(() => makeCompletingConversation());

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({ conversationKey: "conv-val", content: "Hello" }),
    });
    expect(res.status).toBe(400);

    await stopServer();
  });

  test("returns 400 when content is empty", async () => {
    await startServer(() => makeCompletingConversation());

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey: "conv-empty",
        content: "",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res.status).toBe(400);

    await stopServer();
  });

  test("accepts message when conversationKey is omitted (cadet channel mints fresh)", async () => {
    await startServer(() => makeCompletingConversation());

    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        content: "Hello",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res.status).toBe(202);
    const body = sendMessageResponseSchema.parse(await res.json());
    expect(body.accepted).toBe(true);
    expect(body.conversationId).toBeTruthy();

    // The cadet channel never falls through to the shared
    // `default:cadet:<interface>` thread: each empty-handed send mints
    // a fresh conversation so the first-message id surfaces to the client.
    expect(getConversationByKey("default:cadet:macos")).toBeNull();

    await stopServer();
  });

  test("two empty-handed cadet sends each mint distinct conversations", async () => {
    await startServer(() => makeCompletingConversation());

    const res1 = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        content: "First",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res1.status).toBe(202);
    const body1 = sendMessageResponseSchema.parse(await res1.json());

    const res2 = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        content: "Second",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res2.status).toBe(202);
    const body2 = sendMessageResponseSchema.parse(await res2.json());

    expect(body1.conversationId).toBeTruthy();
    expect(body2.conversationId).toBeTruthy();
    expect(body1.conversationId).not.toBe(body2.conversationId);

    await stopServer();
  });

  test("two empty-handed phone sends share the default channel thread", async () => {
    await startServer(() => makeCompletingConversation());

    const res1 = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        content: "First",
        sourceChannel: "phone",
        interface: "phone",
      }),
    });
    expect(res1.status).toBe(202);
    const body1 = sendMessageResponseSchema.parse(await res1.json());

    const res2 = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        content: "Second",
        sourceChannel: "phone",
        interface: "phone",
      }),
    });
    expect(res2.status).toBe(202);
    const body2 = sendMessageResponseSchema.parse(await res2.json());

    // Non-cadet channels keep the legacy `default:<channel>:<interface>`
    // co-location so repeated inbound messages from the same external
    // channel/interface land on a single thread.
    expect(body1.conversationId).toBe(body2.conversationId);
    const mapping = getConversationByKey("default:phone:phone");
    expect(mapping).not.toBeNull();
    assert(body1.conversationId);
    expect(mapping!.conversationId).toBe(body1.conversationId);

    await stopServer();
  });

  test("auto-deny resolves the guardian request so stale records do not cause pending_interaction_not_found", async () => {
    const conversationKey = "conv-auto-deny-guardian";
    const { conversationId } = getOrCreateConversation(conversationKey);
    const requestId = "req-auto-deny-guardian";

    // Step 1: Create a pending approval conversation with a guardian request.
    const { conversation, denyAllPendingConfirmationsMock } =
      makePendingApprovalConversation(requestId, false);

    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
    });
    bridgeState.seedRequest({
      id: requestId,
      kind: "tool_approval",
      sourceType: "desktop",
      sourceChannel: "cadet",
      sourceConversationId: conversationId,
      toolName: "bash",
      guardianPrincipalId: "test-principal-id",
      status: "pending",
      requestCode: "STALE1",
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    await startServer(() => conversation);

    // Step 2: Send a non-approval message to trigger auto-deny of the
    // pending confirmation. "do something else" is not an approval phrase,
    // so tryConsumeGuardianReply won't consume it, and the
    // auto-deny path will fire.
    const res = await fetch(messagesUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({
        conversationKey,
        content: "do something else instead",
        sourceChannel: "cadet",
        interface: "macos",
      }),
    });
    expect(res.status).toBe(202);
    expect(denyAllPendingConfirmationsMock).toHaveBeenCalledTimes(1);

    // Step 3: Verify the guardian request was resolved to "denied".
    // Without the fix, this would remain "pending", causing
    // pending_interaction_not_found errors on subsequent "yes" messages.
    const guardianRequest = bridgeState.getRequest(requestId);
    expect(guardianRequest).toBeDefined();
    expect(guardianRequest!.status).toBe("denied");

    await stopServer();
  });
});

describe("RuntimeHttpServer /v1/desktop/stream upgrade", () => {
  let server: RuntimeHttpServer;
  let baseUrl: string;
  let restoreAuthEnv: () => void;
  const originalContainerized = process.env.IS_CONTAINERIZED;
  const originalPlatform = process.env.IS_CLOUD;

  beforeEach(async () => {
    restoreAuthEnv = requireHttpAuth();
    const port = 0;
    server = new RuntimeHttpServer({ port, hostname: "127.0.0.1" });
    await server.start();
    baseUrl = `127.0.0.1:${server.actualPort}`;
    process.env.IS_CLOUD = "true";
  });

  afterEach(async () => {
    await server.stop();
    restoreAuthEnv();
    if (originalContainerized === undefined) {
      delete process.env.IS_CONTAINERIZED;
    } else {
      process.env.IS_CONTAINERIZED = originalContainerized;
    }
    if (originalPlatform === undefined) {
      delete process.env.IS_CLOUD;
    } else {
      process.env.IS_CLOUD = originalPlatform;
    }
  });

  test("refuses a non-private origin with 403", async () => {
    const res = await fetch(`http://${baseUrl}/v1/desktop/stream`, {
      headers: {
        ...upgradeHeaders,
        ...gatewayIdentityHeaders,
        Origin: "https://external.example.com",
      },
    });
    expect(res.status).toBe(403);
    const body = z
      .looseObject({ error: z.looseObject({ message: z.string() }) })
      .parse(await res.json());
    expect(body.error.message).toContain(
      "Direct desktop stream access disabled",
    );
  });

  test("refuses a missing or non-gateway identity with 401", async () => {
    const missing = await fetch(`http://${baseUrl}/v1/desktop/stream`, {
      headers: upgradeHeaders,
    });
    expect(missing.status).toBe(401);

    const actor = await fetch(`http://${baseUrl}/v1/desktop/stream`, {
      headers: { ...upgradeHeaders, ...actorIdentityHeaders },
    });
    expect(actor.status).toBe(401);
  });

  test("upgrades a gateway request and reports the feature gate as close code 4008", async () => {
    // The test daemon is not containerized, so the socket opens and is then
    // closed by the desktop-stream open handler rather than refused pre-upgrade.
    const ws = openBunWebSocket(`ws://${baseUrl}/v1/desktop/stream`, {
      headers: gatewayIdentityHeaders,
    });
    const closed = await waitForClose(ws);
    expect(closed.code).toBe(4008);
    expect(closed.reason).toBe(
      "Virtual desktop is available only on enabled cloud-hosted assistants",
    );
  });
});

test("self-hosted containers cannot stream", async () => {
  const originalPlatform = process.env.IS_CLOUD;
  const originalContainerized = process.env.IS_CONTAINERIZED;
  const restoreAuth = requireHttpAuth();
  const server = new RuntimeHttpServer({ port: 0, hostname: "127.0.0.1" });
  try {
    await server.start();
    process.env.IS_CLOUD = "false";
    process.env.IS_CONTAINERIZED = "true";
    const baseUrl = `127.0.0.1:${server.actualPort}`;
    const ws = openBunWebSocket(`ws://${baseUrl}/v1/desktop/stream`, {
      headers: gatewayIdentityHeaders,
    });
    expect((await waitForClose(ws)).code).toBe(4008);
  } finally {
    await server.stop();
    restoreAuth();
    if (originalPlatform === undefined) {
      delete process.env.IS_CLOUD;
    } else {
      process.env.IS_CLOUD = originalPlatform;
    }
    if (originalContainerized === undefined) {
      delete process.env.IS_CONTAINERIZED;
    } else {
      process.env.IS_CONTAINERIZED = originalContainerized;
    }
  }
});

describe("Live voice through the shared runtime upgrade", () => {
  let restoreAuth: () => void;
  beforeEach(() => {
    restoreAuth = requireHttpAuth();
  });
  afterEach(() => restoreAuth());

  function upgrade(
    identity: Record<string, string>,
    guardianPrincipalId?: string,
  ) {
    const runtime = new RuntimeHttpServer();
    const server = {
      requestIP: () => ({
        address: "127.0.0.1",
        family: "IPv4" as const,
        port: 0,
      }),
      upgrade: mock(() => true),
    };
    const query = new URLSearchParams();
    if (guardianPrincipalId !== undefined) {
      query.set("guardianPrincipalId", guardianPrincipalId);
    }
    const response = runtime["handleLiveVoiceUpgrade"](
      new Request(`http://127.0.0.1/v1/live-voice?${query}`, {
        headers: { ...upgradeHeaders, ...identity },
      }),
      server,
    );
    return { response, server };
  }

  test("forwards the gateway-admitted guardian identity to the session", () => {
    const { response, server } = upgrade(gatewayIdentityHeaders, "user-123");
    expect(response).toBeUndefined();
    expect(server.upgrade).toHaveBeenCalledWith(expect.any(Request), {
      data: { wsType: "live-voice", guardianPrincipalId: "user-123" },
    });
  });

  test("accepts gateway clients without a guardian identity", () => {
    const { response, server } = upgrade(gatewayIdentityHeaders);
    expect(response).toBeUndefined();
    expect(server.upgrade).toHaveBeenCalledWith(expect.any(Request), {
      data: { wsType: "live-voice" },
    });
  });

  test("rejects a forwarded actor identity — the dial asserts the gateway service", () => {
    const { response, server } = upgrade(actorIdentityHeaders, "user-123");
    expect(response?.status).toBe(401);
    expect(server.upgrade).not.toHaveBeenCalled();
  });

  test("rejects an upgrade with no forwarded identity", () => {
    const { response, server } = upgrade({});
    expect(response?.status).toBe(401);
    expect(server.upgrade).not.toHaveBeenCalled();
  });
});

const APP_ID = "app-under-test";

const ACTOR_IDENTITY = {
  "x-cadet-subject": "actor:self:test-principal",
  "x-cadet-principal-type": "actor",
  "x-cadet-scope-profile": "actor_client_v1",
};

/** The grant `assistant oauth proxy-url` hands to a third-party binary. */
const PROXY_GRANT_IDENTITY = {
  "x-cadet-subject": "local:self:oauth-proxy.stripe_link",
  "x-cadet-principal-type": "local",
  "x-cadet-scope-profile": "oauth_proxy_v1",
};

describe("GET /pages/:appId enforces its route policy", () => {
  let server: InstanceType<typeof RuntimeHttpServer>;
  let port = 0;
  let restoreAuth: () => void;
  let wasReady: boolean;

  beforeAll(async () => {
    restoreAuth = requireHttpAuth();
    wasReady = getDbMigrationReadiness().ready;
    // Real store row + real dist/index.html in the per-process workspace.
    seedApp({ id: APP_ID, name: "Test App" });
    const appDir = getAppDirPath(APP_ID);
    mkdirSync(join(appDir, "dist"), { recursive: true });
    writeFileSync(
      join(appDir, "dist", "index.html"),
      '<!DOCTYPE html><html><body><script src="./main.js"></script></body></html>',
    );
    setDbReady(true);
    server = new RuntimeHttpServer({ port: 0, hostname: "127.0.0.1" });
    await server.start();
    port = server.actualPort;
  });

  afterAll(async () => {
    await server?.stop();
    restoreAuth();
    setDbReady(wasReady);
  });

  function fetchPage(
    identity: Record<string, string>,
    appId = APP_ID,
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/pages/${appId}`, {
      headers: identity,
    });
  }

  test("serves the page to a client holding settings.read", async () => {
    const response = await fetchPage(ACTOR_IDENTITY);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    // Relative asset paths are rewritten onto the HTTP dist route.
    expect(await response.text()).toContain(
      `src="/v1/apps/${APP_ID}/dist/main.js"`,
    );
  });

  test("refuses an oauth_proxy_v1 grant", async () => {
    const response = await fetchPage(PROXY_GRANT_IDENTITY);

    expect(response.status).toBe(403);
    const body = z
      .looseObject({ error: z.looseObject({ code: z.string() }) })
      .parse(await response.json());
    expect(body.error.code).toBe("FORBIDDEN");
  });

  test("refuses a request with no token at all", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/pages/${APP_ID}`);

    expect(response.status).toBe(401);
  });

  test("an unknown app is a 404, not a 500", async () => {
    const response = await fetchPage(ACTOR_IDENTITY, "no-such-app");

    expect(response.status).toBe(404);
  });

  test("an id that decodes to a traversal is a 404, not a 500", async () => {
    // The router percent-decodes its path params, so the handler is asked to
    // resolve "../foo". Traversal is refused either way; the caller reads it
    // as an app that does not exist rather than a fault in the daemon.
    const response = await fetchPage(ACTOR_IDENTITY, "%2E%2E%2Ffoo");

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("..");
  });
});

/**
 * The daemon binds two client-facing transports. An occupied runtime HTTP port
 * must abort startup the same way an occupied IPC socket does, so the daemon
 * can never answer IPC (reading healthy to `cadet ps` and platform status)
 * while the gateway proxies /v1/* to a foreign listener.
 */
describe("runtime HTTP port collision", () => {
  const originalPort = process.env.RUNTIME_HTTP_PORT;

  afterEach(async () => {
    resetReadinessForTest();
    await stopRuntimeHttpServer();
    if (originalPort === undefined) {
      delete process.env.RUNTIME_HTTP_PORT;
    } else {
      process.env.RUNTIME_HTTP_PORT = originalPort;
    }
  });

  test("aborts startup when a foreign process holds the runtime HTTP port", async () => {
    /**
     * Tests that a runtime HTTP bind collision fails daemon startup instead of
     * silently degrading to IPC-only operation.
     */

    // GIVEN a foreign process holding a port
    const foreign = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("foreign"),
    });

    // AND the daemon configured to serve HTTP on that same port
    process.env.RUNTIME_HTTP_PORT = String(foreign.port);

    try {
      // WHEN the daemon starts its runtime HTTP server
      const err = await startRuntimeHttpServer().then(
        () => null,
        (e: unknown) => e,
      );

      // THEN startup fails rather than continuing without HTTP
      expect(err).toBeInstanceOf(Error);

      // AND the failure carries the address-collision code the daemon's
      // startup-error categorization branches on
      expect(err).toHaveProperty("code", "EADDRINUSE");

      // AND the message names the occupied port and the env var that moves it
      assert(err instanceof Error);
      expect(err.message).toContain(String(foreign.port));
      expect(err.message).toContain("RUNTIME_HTTP_PORT");
    } finally {
      foreign.stop(true);
    }
  });

  test("reports a runtime HTTP port collision as PORT_IN_USE on stderr", async () => {
    /**
     * Tests that the bind failure reaches consumers that parse the daemon's
     * structured startup-error line (e.g. the macOS app) as PORT_IN_USE.
     */

    // GIVEN a foreign process holding the daemon's runtime HTTP port
    const foreign = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("foreign"),
    });
    process.env.RUNTIME_HTTP_PORT = String(foreign.port);

    // AND stderr captured so the structured startup-error line is observable
    const written: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array) => {
      written.push(chunk.toString());
      return true;
    };

    try {
      // WHEN the daemon's startup error handler reports the bind failure
      const err = await startRuntimeHttpServer().then(
        () => null,
        (e: unknown) => e,
      );
      emitError(err);

      // THEN the structured line categorizes the failure as PORT_IN_USE
      const line = written.find((entry) => entry.includes("DAEMON_ERROR:"));
      expect(line).toBeDefined();
      const structured = jsonObjectSchema.parse(
        JSON.parse(z.string().parse(line).replace("DAEMON_ERROR:", "").trim()),
      );
      expect(structured.error).toBe("PORT_IN_USE");
    } finally {
      process.stderr.write = originalWrite;
      foreign.stop(true);
    }
  });

  test("binds and leaves the singleton serving when the port is free", async () => {
    /**
     * Tests that the collision guard does not turn ordinary startup into a
     * failure: a free port still yields a listening HTTP server.
     */

    // GIVEN a free port for the runtime HTTP server
    const probe = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("probe"),
    });
    const freePort = probe.port;
    probe.stop(true);
    process.env.RUNTIME_HTTP_PORT = String(freePort);

    // WHEN the daemon starts its runtime HTTP server
    const stop = await startRuntimeHttpServer();
    expect(stop).toBe(stopRuntimeHttpServer);

    // THEN the server answers its liveness probe
    const response = await fetch(`http://127.0.0.1:${freePort}/healthz`);
    expect(response.status).toBe(200);

    beginShutdown();
    const draining = await fetch(`http://127.0.0.1:${freePort}/x/example`);
    expect(draining.status).toBe(503);
  });
});

describe("Watch capture target through the shared runtime upgrade", () => {
  let restoreAuth: () => void;
  beforeEach(() => {
    restoreAuth = requireHttpAuth();
  });
  afterEach(() => restoreAuth());

  function upgrade(params: string) {
    const runtime = new RuntimeHttpServer();
    const server = {
      requestIP: () => ({
        address: "127.0.0.1",
        family: "IPv4" as const,
        port: 0,
      }),
      upgrade: mock(() => true),
    };
    const response = runtime["handleWatchStreamUpgrade"](
      new Request(
        `http://127.0.0.1/v1/watch/stream?mimeType=audio/pcm&sampleRate=16000&${params}`,
        { headers: { ...upgradeHeaders, ...gatewayIdentityHeaders } },
      ),
      server,
    );
    return { response, server };
  }

  test.each([
    ["captureWindowId=4242", { kind: "window", windowId: 4242 }],
    ["captureDisplayId=7", { kind: "display", displayId: 7 }],
    ["", undefined],
  ])("preserves the selected target: %s", (params, captureTarget) => {
    const { response, server } = upgrade(params);
    expect(response).toBeUndefined();
    expect(server.upgrade).toHaveBeenCalledWith(expect.any(Request), {
      data: expect.objectContaining({
        wsType: "watch-stream",
        mimeType: "audio/pcm",
        sampleRate: 16000,
        captureTarget,
      }),
    });
  });

  test.each([
    "captureWindowId=abc",
    "captureDisplayId=-1",
    "captureWindowId=1&captureDisplayId=2",
  ])("refuses an invalid target before upgrading: %s", (params) => {
    const { response, server } = upgrade(params);
    expect(response?.status).toBe(400);
    expect(server.upgrade).not.toHaveBeenCalled();
  });
});
