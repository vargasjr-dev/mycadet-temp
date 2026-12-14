import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { callHandler } from "../../__tests__/helpers/call-route-handler.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import {
  asConversation,
  mockMessageQueue,
} from "../../__tests__/helpers/mock-conversation.js";
import { getEffectiveEnabledPluginSet } from "../../daemon/conversation-tool-setup.js";
import type { ConversationCreateOptions } from "../../daemon/handlers/shared.js";
import type { Message } from "../../providers/types.js";
import { AssistantEventHub } from "../assistant-event-hub.js";
import type { AuthContext } from "../auth/types.js";
import { handleSendMessage } from "./conversation-routes.js";
/**
 * Tests for per-conversation `enabledPlugins` wiring in the POST /v1/messages
 * handler.
 *
 * Validates that when a message mints/targets a conversation:
 * - `enabledPlugins: [...]` is applied to the live conversation via
 *   `setEnabledPlugins`, which persists to the row (setConversationEnabledPlugins)
 *   under the hood, observable via getEffectiveEnabledPluginSet.
 * - `[]` scopes the chat to no plugins (empty set).
 * - explicit `null` clears to the default (no per-chat restriction).
 * - omitting the field leaves the stored value untouched (no persist call).
 */

process.env.DISABLE_HTTP_AUTH = "true";

const routeGuardianReplyMock = mock(async () => ({
  consumed: false,
  decisionApplied: false,
  type: "not_consumed" as const,
}));

const addMessageMock = mock(
  async (
    _conversationId: string,
    role: string,
    _content?: string,
    _metadata?: Record<string, unknown>,
  ) => ({
    deduplicated: false,
    id: role === "user" ? "persisted-user-id" : "persisted-assistant-id",
  }),
);

const setConversationEnabledPluginsMock = mock(
  (_conversationId: string, _plugins: string[] | null) => {},
);

mock.module("../../persistence/conversation-key-store.js", () => ({
  getOrCreateConversation: () => ({ conversationId: "conv-plugins-test" }),
  getConversationByKey: () => null,
}));

mock.module("../guardian-reply-router.js", () => ({
  routeGuardianReply: routeGuardianReplyMock,
}));
mock.module("../../channels/gateway-guardian-requests.js", () => ({
  createGuardianRequest: async (params: Record<string, unknown>) => ({
    ...params,
    requestCode: "ABC123",
  }),
}));

mock.module("../confirmation-request-guardian-bridge.js", () => ({
  bridgeConfirmationRequestToGuardian: async () => undefined,
}));

mock.module("../../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  addMessage: addMessageMock,
  extractImageSourcePaths: () => undefined,
  getConversation: () => null,
  getConversationOverrideProfile: () => undefined,
  getMessages: () => [],
  provenanceFromTrustContext: (ctx: unknown) =>
    ctx
      ? { provenanceTrustClass: jsonObjectSchema.parse(ctx).trustClass }
      : { provenanceTrustClass: "unknown" },
  setConversationOriginChannelIfUnset: () => {},
  setConversationOriginInterfaceIfUnset: () => {},
  setConversationInferenceProfile: () => {},
  setConversationEnabledPlugins: setConversationEnabledPluginsMock,
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
  recordConversationPersistedSeq: () => {},
}));

mock.module("../../persistence/conversation-disk-view.js", () => ({
  syncMessageToDisk: () => {},
  updateMetaFile: () => {},
}));

mock.module("../../persistence/attachments-store.js", () => ({
  getAttachmentsByIds: () => [],
  resolveAttachmentsForPersist: () => [],
  attachmentExists: () => false,
  linkAttachmentToMessage: () => {},
  attachInlineAttachmentToMessage: () => {},
  validateAttachmentUpload: () => ({ ok: true }),
}));

mock.module("../../daemon/conversation-process.js", () => ({
  buildModelInfoEvent: () => ({
    type: "model_info",
    model: "claude-opus-4-7",
    provider: "anthropic",
    configuredProviders: ["anthropic"],
  }),
  isModelSlashCommand: () => false,
  formatCompactResult: () => "",
}));

const realLocalActorIdentity = await import("../local-actor-identity.js");
mock.module("../local-actor-identity.js", () => ({
  ...realLocalActorIdentity,
  findLocalGuardianPrincipalId: async () =>
    mockGuardians?.find(
      (g) => g.channelType === "cadet" && g.status === "active",
    )?.principalId,
}));

mock.module("../trust-context-resolver.js", () => ({
  resolveTrustContext: () => ({
    trustClass: "guardian",
    sourceChannel: "cadet",
  }),
  withSourceChannel: (sourceChannel: unknown, ctx: unknown) => ({
    ...jsonObjectSchema.parse(ctx),
    sourceChannel,
  }),
}));

// Capture the sourceActorPrincipalId that handleSendMessage threads into
// shouldAttachHostProxyForCapability / preactivateHostProxySkills, so tests
// can assert the dev-bypass translation landed before the CU proxy gate.
// The macOS "native_support" path short-circuits before reading the
// principal, so only web/ios turns exercise the same-actor branch.
const hostProxyAttachCalls: Array<{
  capability: string;
  sourceInterface: unknown;
  sourceActorPrincipalId: string | undefined;
}> = [];
const preactivateCalls: Array<{
  sourceInterface: unknown;
  sourceActorPrincipalId: string | undefined;
}> = [];
mock.module("../../daemon/host-proxy-preactivation.js", () => ({
  shouldAttachHostProxyForCapability: (
    capability: string,
    sourceInterface: unknown,
    sourceActorPrincipalId: string | undefined,
  ) => {
    hostProxyAttachCalls.push({
      capability,
      sourceInterface,
      sourceActorPrincipalId,
    });
    // Return false so the route skips proxy instantiation; we only care
    // that the translated principal reached the gate.
    return false;
  },
  preactivateHostProxySkills: (
    _conversation: unknown,
    sourceInterface: unknown,
    sourceActorPrincipalId: string | undefined,
  ) => {
    preactivateCalls.push({ sourceInterface, sourceActorPrincipalId });
  },
}));

let mockGuardians: Array<Record<string, unknown>> | null = [
  {
    channelType: "cadet",
    contactId: "guardian-contact",
    principalId: "test-user",
    address: "test-user",
    status: "active",
  },
];

mock.module("../../contacts/guardian-delivery-reader.js", () => ({
  getGuardianDelivery: async () => mockGuardians,
  guardianForChannel: (
    list: Array<Record<string, unknown>>,
    channelType: string,
  ) => list.find((g) => g.channelType === channelType && g.status === "active"),
}));

const ipcCallMock = mock(
  async (): Promise<Record<string, unknown> | undefined> => ({ ok: true }),
);
mock.module("../../ipc/gateway-client.js", () => ({
  ipcCall: ipcCallMock,
}));

function makeConversation() {
  const runAgentLoop = mock(async () => undefined);
  const persistUserMessage = mock(async () => ({
    id: "persisted-user-id",
    deduplicated: false,
  }));
  const messages: Message[] = [];
  let processing = false;
  const conversation = asConversation({
    conversationId: "conv-plugins-test",
    messages,
    abortController: null,
    currentRequestId: undefined,
    queue: mockMessageQueue({ length: 0 }),
    setTrustContext: () => {},
    replayActivityState: () => {},
    emitConfirmationStateChanged: () => {},
    emitActivityState: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    getTurnChannelContext: () => null,
    getTurnInterfaceContext: () => null,
    ensureActorScopedHistory: async () => {},
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    // Mirrors the real Conversation.setEnabledPlugins, which persists to the
    // row via setConversationEnabledPlugins as it updates the live instance.
    setEnabledPlugins: (plugins: string[] | null): void => {
      conversation.enabledPlugins = plugins;
      setConversationEnabledPluginsMock("conv-plugins-test", plugins);
    },
    hasAnyPendingConfirmation: () => false,
    denyAllPendingConfirmations: () => {},
    enqueueMessage: () => ({ queued: true, requestId: "queued-id" }),
    persistUserMessage,
    runAgentLoop,
    setPreactivatedSkillIds: () => {},
    drainQueue: async (_reason?: string) => {},
    kickDrainQueue(
      this: { drainQueue: (reason?: string) => Promise<void> },
      reason: string = "loop_complete",
      _origin?: string,
    ) {
      return this.drainQueue(reason);
    },
    warmPromptCache: async () => {},
    getMessages: () => messages,
    assistantId: "self",
    trustContext: undefined,
    hasPendingConfirmation: () => false,
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    usageStats: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.05 },
  });
  conversation.enabledPlugins = null;
  return { conversation, runAgentLoop };
}

function makeRequest(extras: Record<string, unknown> = {}) {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-cadet-actor-principal-id": "test-user",
      "x-cadet-principal-type": "actor",
    },
    body: JSON.stringify({
      conversationKey: "plugins-test-key",
      content: "hello there",
      sourceChannel: "cadet",
      interface: "macos",
      ...extras,
    }),
  });
}

function makeDeps(
  conversation: import("../../daemon/conversation.js").Conversation,
) {
  return {
    sendMessageDeps: {
      getOrCreateConversation: async () => conversation,
      assistantEventHub: Object.assign(new AssistantEventHub(), {
        publish: async () => {},
      }),
      resolveAttachments: () => [],
    },
  };
}

describe("handleSendMessage enabledPlugins", () => {
  beforeEach(() => {
    addMessageMock.mockClear();
    setConversationEnabledPluginsMock.mockClear();
    ipcCallMock.mockClear();
  });

  afterEach(() => {
    setConversationEnabledPluginsMock.mockClear();
  });

  test("persists and applies enabledPlugins when minting a conversation", async () => {
    const { conversation } = makeConversation();
    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(conversation)),
      makeRequest({ enabledPlugins: ["a", "b"] }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);

    // Persisted to the conversation row.
    expect(setConversationEnabledPluginsMock).toHaveBeenCalledTimes(1);
    expect(setConversationEnabledPluginsMock).toHaveBeenCalledWith(
      "conv-plugins-test",
      ["a", "b"],
    );

    // Applied to the live conversation instance: the user's selection, unioned
    // with the always-on first-party defaults (which the pills never list).
    const effective = getEffectiveEnabledPluginSet(conversation);
    expect(effective?.has("a")).toBe(true);
    expect(effective?.has("b")).toBe(true);
    expect(effective?.has("default-memory")).toBe(true);
  });

  test("empty array scopes the chat to no plugins", async () => {
    const { conversation } = makeConversation();
    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(conversation)),
      makeRequest({ enabledPlugins: [] }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    expect(setConversationEnabledPluginsMock).toHaveBeenCalledWith(
      "conv-plugins-test",
      [],
    );
    // No user plugins are in scope, but the always-on first-party defaults are
    // never filtered out — core runtime infra must keep running.
    const effective = getEffectiveEnabledPluginSet(conversation);
    expect(effective).not.toBeNull();
    expect(effective?.has("default-memory")).toBe(true);
    expect(effective?.has("a")).toBe(false);
  });

  test("explicit null clears to the default (no per-chat restriction)", async () => {
    const { conversation } = makeConversation();
    conversation.enabledPlugins = ["pre-existing"];
    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(conversation)),
      makeRequest({ enabledPlugins: null }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    expect(setConversationEnabledPluginsMock).toHaveBeenCalledWith(
      "conv-plugins-test",
      null,
    );
    expect(getEffectiveEnabledPluginSet(conversation)).toBeNull();
  });

  test("omitting the field leaves the stored value untouched", async () => {
    const { conversation } = makeConversation();
    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(conversation)),
      makeRequest(),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    expect(setConversationEnabledPluginsMock).not.toHaveBeenCalled();
    expect(getEffectiveEnabledPluginSet(conversation)).toBeNull();
  });

  test("rejects non-array, non-null enabledPlugins values", async () => {
    const { conversation } = makeConversation();
    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(conversation)),
      makeRequest({ enabledPlugins: "not-an-array" }),
      undefined,
      202,
    );

    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("enabledPlugins");
    expect(setConversationEnabledPluginsMock).not.toHaveBeenCalled();
  });
});

const _testAuthContext: AuthContext = {
  subject: "actor:self:test-actor",
  principalType: "actor",
  assistantId: "self",
  actorPrincipalId: "test-actor",
  scopeProfile: "actor_client_v1",
  scopes: new Set([
    "chat.read",
    "chat.write",
    "approval.read",
    "approval.write",
    "settings.read",
    "settings.write",
    "attachments.read",
    "attachments.write",
    "calls.read",
    "calls.write",
  ]),
  policyEpoch: 1,
};

// ── Helper: create a minimal mock conversation ─────────────────────────────
function makeParityConversation(overrides: Record<string, unknown> = {}) {
  return asConversation({
    setTrustContext: () => {},
    replayActivityState: () => {},
    addPreactivatedSkillId: () => {},
    emitConfirmationStateChanged: () => {},
    emitActivityState: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    ensureActorScopedHistory: async () => {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    isProcessing: () => false,
    hasAnyPendingConfirmation: () => false,
    denyAllPendingConfirmations: () => {},
    enqueueMessage: () => ({ queued: true, requestId: "queued-id" }),
    persistUserMessage: mock(async () => ({
      id: "persisted-user-id",
      deduplicated: false,
    })),
    runAgentLoop: mock(async () => undefined),
    getMessages: () => [],
    assistantId: "self",
    trustContext: undefined,
    hasPendingConfirmation: () => false,
    ...overrides,
  });
}

// ── Helper: create an HTTP request to POST /v1/messages ────────────────────
function makeParityRequest(
  content: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-cadet-actor-principal-id": "test-user",
      "x-cadet-principal-type": "actor",
      ...headers,
    },
    body: JSON.stringify({
      conversationKey: "parity-test-key",
      content,
      sourceChannel: "cadet",
      interface: "macos",
      ...extra,
    }),
  });
}

// ── Helper: send a message through handleSendMessage ───────────────────────
async function sendMessage(
  content: string,
  conversationObj: import("../../daemon/conversation.js").Conversation,
  extra: Record<string, unknown> = {},
  options: {
    onGetOrCreateConversation?: (
      conversationId: string,
      opts?: ConversationCreateOptions,
    ) => void;
    headers?: Record<string, string>;
  } = {},
) {
  return callHandler(
    (args) =>
      handleSendMessage(args, {
        sendMessageDeps: {
          getOrCreateConversation: async (conversationId, opts) => {
            options.onGetOrCreateConversation?.(conversationId, opts);
            return conversationObj;
          },
          assistantEventHub: Object.assign(new AssistantEventHub(), {
            publish: async () => {},
          }),
          resolveAttachments: () => [],
        },
      }),
    makeParityRequest(content, extra, options.headers ?? {}),
    undefined,
    202,
  );
}

// ============================================================================
// RECORDING INTENT — deliberately NOT intercepted on HTTP path
// ============================================================================
describe("HTTP POST /v1/messages does not intercept recording intents (by design)", () => {
  beforeEach(() => {
    routeGuardianReplyMock.mockClear();
    addMessageMock.mockClear();
  });

  test("recording commands pass through to the agent loop as regular messages", async () => {
    // The HTTP path deliberately does not intercept recording commands.
    // Dedicated /v1/recording/* endpoints handle recording lifecycle.
    // Text-based recording intent interception was retired with the
    // legacy handleUserMessage entry point.
    const persistUserMessage = mock(async () => ({
      id: "persisted-msg-id",
      deduplicated: false,
    }));
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage("start recording", conversation);

    expect(res.status).toBe(202);
    expect(persistUserMessage).toHaveBeenCalledTimes(1);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });

  test("structured commandIntent recording actions are ignored by HTTP path", async () => {
    // Even when the request includes a structured commandIntent for recording,
    // the HTTP path does not parse or act on it — handleSendMessage only reads
    // content, conversationKey, attachmentIds, sourceChannel, and interface.
    // This ensures a future regression that starts parsing commandIntent would
    // be caught.
    const persistUserMessage = mock(async () => ({
      id: "persisted-msg-id",
      deduplicated: false,
    }));
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage("start screen recording", conversation, {
      commandIntent: { type: "start_recording", payload: "screen" },
    });

    expect(res.status).toBe(202);
    expect(persistUserMessage).toHaveBeenCalledTimes(1);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });

  test("stop recording commands pass through to the agent loop", async () => {
    const persistUserMessage = mock(async () => ({
      id: "persisted-msg-id",
      deduplicated: false,
    }));
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage("stop recording", conversation);

    expect(res.status).toBe(202);
    expect(persistUserMessage).toHaveBeenCalledTimes(1);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// CLIENT TIMEZONE — optional HTTP metadata
// ============================================================================
describe("HTTP POST /v1/messages clientTimezone transport metadata", () => {
  beforeEach(() => {
    routeGuardianReplyMock.mockClear();
    addMessageMock.mockClear();
  });

  test("passes canonical clientTimezone through host-proxy transport", async () => {
    const persistUserMessage = mock(async () => ({
      id: "persisted-msg-id",
      deduplicated: false,
    }));
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });
    let capturedOptions: ConversationCreateOptions | undefined;

    const res = await sendMessage(
      "hello",
      conversation,
      { clientTimezone: "america/new_york" },
      {
        onGetOrCreateConversation: (_conversationId, opts) => {
          capturedOptions = opts;
        },
      },
    );

    expect(res.status).toBe(202);
    expect(capturedOptions).toEqual({
      transport: {
        channelId: "cadet",
        interfaceId: "macos",
        clientTimezone: "America/New_York",
      },
    });
  });

  test("passes canonical clientTimezone through non-host-proxy transport", async () => {
    const persistUserMessage = mock(async () => ({
      id: "persisted-msg-id",
      deduplicated: false,
    }));
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });
    let capturedOptions: ConversationCreateOptions | undefined;

    const res = await sendMessage(
      "hello",
      conversation,
      { interface: "ios", clientTimezone: "europe/london" },
      {
        onGetOrCreateConversation: (_conversationId, opts) => {
          capturedOptions = opts;
        },
      },
    );

    expect(res.status).toBe(202);
    expect(capturedOptions).toEqual({
      transport: {
        channelId: "cadet",
        interfaceId: "ios",
        clientTimezone: "Europe/London",
      },
    });
  });

  test("drops invalid clientTimezone without rejecting the message", async () => {
    const persistUserMessage = mock(async () => ({
      id: "persisted-msg-id",
      deduplicated: false,
    }));
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });
    let capturedOptions: ConversationCreateOptions | undefined;

    const res = await sendMessage(
      "hello",
      conversation,
      { clientTimezone: "not-a-timezone" },
      {
        onGetOrCreateConversation: (_conversationId, opts) => {
          capturedOptions = opts;
        },
      },
    );

    expect(res.status).toBe(202);
    expect(capturedOptions).toEqual({
      transport: {
        channelId: "cadet",
        interfaceId: "macos",
      },
    });
    expect(persistUserMessage).toHaveBeenCalledTimes(1);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });
});

describe("HTTP POST /v1/messages visibleAppId transport metadata", () => {
  beforeEach(() => {
    routeGuardianReplyMock.mockClear();
    addMessageMock.mockClear();
  });

  async function captureTransport(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const conversation = makeParityConversation({
      persistUserMessage: mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      })),
      runAgentLoop: mock(async () => undefined),
    });
    let capturedOptions: ConversationCreateOptions | undefined;

    const res = await sendMessage("hello", conversation, body, {
      onGetOrCreateConversation: (_conversationId, opts) => {
        capturedOptions = opts;
      },
    });

    expect(res.status).toBe(202);
    return jsonObjectSchema.optional().parse(capturedOptions?.transport);
  }

  test("carries the reported visible app onto the transport", async () => {
    expect(await captureTransport({ visibleAppId: "app-abc" })).toEqual({
      channelId: "cadet",
      interfaceId: "macos",
      visibleAppId: "app-abc",
    });
  });

  test("omits visibleAppId when no app is in view", async () => {
    expect(await captureTransport({})).toEqual({
      channelId: "cadet",
      interfaceId: "macos",
    });
  });

  test("carries a long plugin-bundled app id, which the viewer can open", async () => {
    // `plugins~<plugin>~<app>`, both segments at the filesystem's 255-byte
    // ceiling. The open route resolves ids this long, so ingress must not clip
    // them or the app on screen goes unreported.
    const longPluginAppId = `plugins~${"p".repeat(255)}~${"a".repeat(255)}`;

    expect(await captureTransport({ visibleAppId: longPluginAppId })).toEqual({
      channelId: "cadet",
      interfaceId: "macos",
      visibleAppId: longPluginAppId,
    });
  });

  test("drops a traversal-shaped visibleAppId without rejecting the message", async () => {
    expect(
      await captureTransport({ visibleAppId: "../../etc/passwd" }),
    ).toEqual({
      channelId: "cadet",
      interfaceId: "macos",
    });
  });
});

// ============================================================================
// CLIENT METADATA — sanitized x-cadet-* headers persisted under
// metadata.client for turn analytics
// ============================================================================
describe("HTTP POST /v1/messages client metadata headers", () => {
  beforeEach(() => {
    routeGuardianReplyMock.mockClear();
    addMessageMock.mockClear();
  });

  const clientMetadataHeaders = {
    "x-cadet-browser-family": "safari",
    "x-cadet-browser-version": "17",
    "x-cadet-client-os": "ios",
    "x-cadet-interface-version": "1.2.3",
  };

  test("persists client metadata on immediate user messages", async () => {
    const persistUserMessage = mock(
      async (_options: { metadata?: Record<string, unknown> }) => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }),
    );
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage(
      "hello",
      conversation,
      {},
      {
        headers: clientMetadataHeaders,
      },
    );

    expect(res.status).toBe(202);
    expect(persistUserMessage).toHaveBeenCalledTimes(1);
    const persistCall = persistUserMessage.mock.calls[0];
    expect(persistCall).toBeDefined();
    const [persistOptions] = persistCall;
    expect(persistOptions.metadata).toEqual({
      client: {
        browser_family: "safari",
        browser_version: "17",
        os: "ios",
        interface_version: "1.2.3",
      },
    });
  });

  test("persists client metadata on queued user messages", async () => {
    const enqueueMessage = mock(
      (_options: { metadata?: Record<string, unknown> }) => ({
        queued: true,
        requestId: "queued-id",
      }),
    );
    const conversation = makeParityConversation({
      isProcessing: () => true,
      enqueueMessage,
    });

    const res = await sendMessage(
      "hello",
      conversation,
      {},
      {
        headers: clientMetadataHeaders,
      },
    );

    expect(res.status).toBe(202);
    expect(enqueueMessage).toHaveBeenCalledTimes(1);
    const enqueueCall = enqueueMessage.mock.calls[0];
    expect(enqueueCall).toBeDefined();
    const [enqueueOptions] = enqueueCall;
    expect(enqueueOptions.metadata).toMatchObject({
      client: {
        browser_family: "safari",
        browser_version: "17",
        os: "ios",
        interface_version: "1.2.3",
      },
    });
  });

  test("malformed header values are dropped, valid ones kept", async () => {
    const persistUserMessage = mock(
      async (_options: { metadata?: Record<string, unknown> }) => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }),
    );
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage(
      "hello",
      conversation,
      {},
      {
        headers: {
          // Uppercase + space + disallowed chars → normalized or dropped.
          "x-cadet-browser-family": "  SAFARI  ",
          "x-cadet-browser-version": "not allowed!",
          "x-cadet-client-os": "a".repeat(65),
        },
      },
    );

    expect(res.status).toBe(202);
    const [persistOptions] = persistUserMessage.mock.calls[0];
    expect(persistOptions.metadata).toEqual({
      client: { browser_family: "safari" },
    });
  });

  test("no client metadata headers → metadata unchanged", async () => {
    const persistUserMessage = mock(
      async (_options: { metadata?: Record<string, unknown> }) => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }),
    );
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage("hello", conversation);

    expect(res.status).toBe(202);
    const [persistOptions] = persistUserMessage.mock.calls[0];
    expect(persistOptions.metadata).toBeUndefined();
  });

  // Persistence merges the row's `client.os` from two sources and only one of
  // them is this row's own: the request. Threading the body's `clientOs` is
  // what lets it tell a reported OS apart from the one a transport-less turn
  // inherits off the live conversation.
  test("threads the body clientOs as this row's own OS evidence", async () => {
    const persistUserMessage = mock(
      async (_options: { requestClientOs?: string }) => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }),
    );
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage("hello", conversation, {
      clientOs: "macos",
    });

    expect(res.status).toBe(202);
    const [persistOptions] = persistUserMessage.mock.calls[0];
    expect(persistOptions.requestClientOs).toBe("macos");
  });

  test("omits the OS evidence when the body reports no clientOs", async () => {
    const persistUserMessage = mock(
      async (_options: { requestClientOs?: string }) => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }),
    );
    const runAgentLoop = mock(async () => undefined);
    const conversation = makeParityConversation({
      persistUserMessage,
      runAgentLoop,
    });

    const res = await sendMessage("hello", conversation);

    expect(res.status).toBe(202);
    const [persistOptions] = persistUserMessage.mock.calls[0];
    expect(persistOptions.requestClientOs).toBeUndefined();
  });
});

// ============================================================================
// TRUST CONTEXT — derived from the gateway guardian binding
// ============================================================================
describe("HTTP POST /v1/messages trust context from the gateway binding", () => {
  beforeEach(() => {
    mockGuardians = [
      {
        channelType: "cadet",
        contactId: "guardian-contact",
        principalId: "test-user",
        address: "test-user",
        status: "active",
      },
    ];
  });

  function requestAs(principalId: string, sourceChannel = "cadet") {
    return new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-cadet-actor-principal-id": principalId,
        "x-cadet-principal-type": "actor",
      },
      body: JSON.stringify({
        conversationKey: "trust-test-key",
        content: "hi",
        sourceChannel,
        interface: "macos",
      }),
    });
  }

  async function trustContextFor(
    principalId: string,
    sourceChannel = "cadet",
  ): Promise<Record<string, unknown>> {
    let captured: Record<string, unknown> | undefined;
    const conversation = makeParityConversation({
      setTrustContext: (ctx: Record<string, unknown>) => {
        captured = ctx;
      },
    });
    const res = await callHandler(
      (args) =>
        handleSendMessage(args, {
          sendMessageDeps: {
            getOrCreateConversation: async () => conversation,
            assistantEventHub: Object.assign(new AssistantEventHub(), {
              publish: async () => {},
            }),
            resolveAttachments: () => [],
          },
        }),
      requestAs(principalId, sourceChannel),
      undefined,
      202,
    );
    expect(res.status).toBe(202);
    return captured ?? {};
  }

  async function trustClassFor(principalId: string): Promise<string> {
    return z.string().parse((await trustContextFor(principalId)).trustClass);
  }

  test("guardian principal resolves to guardian context", async () => {
    expect(await trustClassFor("test-user")).toBe("guardian");
  });

  test("non-guardian principal stays unknown", async () => {
    expect(await trustClassFor("cadet-principal-stranger")).toBe("unknown");
  });

  test("a stale JWT principal stays unknown after the gateway rebinds", async () => {
    mockGuardians = [
      {
        channelType: "cadet",
        contactId: "guardian-contact",
        principalId: "cadet-principal-stale",
        address: "cadet-principal-stale",
        status: "active",
      },
    ];

    expect(await trustClassFor("cadet-principal-healed")).toBe("unknown");
  });

  test("dev-bypass maps the gateway guardian principal to guardian", async () => {
    expect(await trustClassFor("dev-bypass")).toBe("guardian");
  });

  test("dev-bypass fails closed to unknown on an empty gateway", async () => {
    // No active gateway binding: dev-bypass cannot translate to a real guardian.
    mockGuardians = [];
    expect(await trustClassFor("dev-bypass")).toBe("unknown");
  });

  test("preserves the request body channel on the guardian-match happy path", async () => {
    const ctx = await trustContextFor("test-user", "telegram");
    expect(ctx.trustClass).toBe("guardian");
    expect(ctx.sourceChannel).toBe("telegram");
  });

  // A web turn's "dev-bypass" principal must translate to the real guardian
  // principal before the CU same-actor proxy-attachment gate,
  // so it matches the macOS client's SSE-registered principal.
  test("dev-bypass is translated to the guardian principal before the CU proxy attach gate (web turn)", async () => {
    hostProxyAttachCalls.length = 0;
    preactivateCalls.length = 0;
    const conversation = makeParityConversation();
    const res = await callHandler(
      (args) =>
        handleSendMessage(args, {
          sendMessageDeps: {
            getOrCreateConversation: async () => conversation,
            assistantEventHub: Object.assign(new AssistantEventHub(), {
              publish: async () => {},
            }),
            resolveAttachments: () => [],
          },
        }),
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cadet-actor-principal-id": "dev-bypass",
          "x-cadet-principal-type": "actor",
        },
        body: JSON.stringify({
          conversationKey: "cu-attach-key",
          content: "hi",
          sourceChannel: "cadet",
          interface: "web",
        }),
      }),
      undefined,
      202,
    );
    expect(res.status).toBe(202);

    // The CU attach gate receives the translated guardian principal, not
    // the raw "dev-bypass" string.
    const cuCall = hostProxyAttachCalls.find((c) => c.capability === "host_cu");
    expect(cuCall).toBeDefined();
    expect(cuCall?.sourceActorPrincipalId).toBe("test-user");
    expect(cuCall?.sourceActorPrincipalId).not.toBe("dev-bypass");

    // Preactivation receives the same translated principal.
    const preactivateCall = preactivateCalls[0];
    expect(preactivateCall?.sourceActorPrincipalId).toBe("test-user");
  });

  test("real (non-dev-bypass) principal passes through the CU proxy attach gate unchanged", async () => {
    hostProxyAttachCalls.length = 0;
    const conversation = makeParityConversation();
    await callHandler(
      (args) =>
        handleSendMessage(args, {
          sendMessageDeps: {
            getOrCreateConversation: async () => conversation,
            assistantEventHub: Object.assign(new AssistantEventHub(), {
              publish: async () => {},
            }),
            resolveAttachments: () => [],
          },
        }),
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cadet-actor-principal-id": "real-jwt-principal",
          "x-cadet-principal-type": "actor",
        },
        body: JSON.stringify({
          conversationKey: "cu-attach-real-key",
          content: "hi",
          sourceChannel: "cadet",
          interface: "web",
        }),
      }),
      undefined,
      202,
    );

    const cuCall = hostProxyAttachCalls.find((c) => c.capability === "host_cu");
    expect(cuCall?.sourceActorPrincipalId).toBe("real-jwt-principal");
  });
});
