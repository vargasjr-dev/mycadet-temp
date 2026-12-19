import {
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { waitFor } from "../../__tests__/helpers/wait-for.js";
import type {
  AssistantEvent,
  AssistantEventEnvelope,
} from "../../api/index.js";
import { LlmContextResponseSchema } from "../../api/responses/llm-context-response.js";
import {
  getConfig,
  invalidateConfigCache,
  loadRawConfig,
  setNestedValue,
} from "../../config/loader.js";
import { AssistantConfigSchema } from "../../config/schema.js";
import { MessageQueue } from "../../daemon/conversation-queue-manager.js";
import {
  deleteConversation,
  setConversation,
} from "../../daemon/conversation-registry.js";
import type { ConversationCreateType } from "../../persistence/conversation-types.js";
import {
  getDb,
  getLogsDb,
  getMemorySqlite,
} from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import {
  conversationKeys,
  conversations,
  messages,
} from "../../persistence/schema/conversations.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import { llmRequestLogs } from "../../persistence/schema/infrastructure.js";
import {
  sampleConcepts as sharedSampleConcepts,
  sampleConfig,
} from "../../plugins/defaults/memory/__tests__/fixtures/memory-v2-activation-fixtures.js";
import {
  backfillMemoryV2ActivationMessageId,
  type MemoryV2ConceptRowRecord,
  recordMemoryV2ActivationLog,
} from "../../plugins/defaults/memory/v2/activation-log-store.js";
import {
  createConnection,
  getConnection,
} from "../../providers/inference/connections.js";
import { isPlainObject } from "../../util/object.js";
import { assistantEventHub } from "../assistant-event-hub.js";
import {
  commitConfigWrite,
  handleSetConfigByKey,
  ROUTES,
} from "./conversation-query-routes.js";
import { BadRequestError } from "./errors.js";

// In-memory source of truth for the workspace raw config. Tests assign or
// mutate this, then `seedRawConfig()` mirrors it to the real config.json the
// loader reads. Config-editing routes write back through the real
// `saveRawConfig`, so persisted state is asserted via `loadRawConfig()`.
let rawConfigFixture: Record<string, unknown> = {};
// Counters so tests can assert that `commitConfigWrite` ran its post-write
// side effects. Both downstream modules stay mocked. Each committed write
// bumps them once; a guard-rejection leaves them at zero.
let initializeProvidersCalls = 0;
let clearEmbeddingBackendCacheCalls = 0;

let seedMtimeSeq = 0;
/** Write `rawConfigFixture` to the workspace config.json for the real loader. */
function seedRawConfig(): void {
  const path = join(process.env.CADET_WORKSPACE_DIR!, "config.json");
  writeFileSync(path, JSON.stringify(rawConfigFixture));
  // Monotonic mtime bump so the loader's size+mtime+ctime signature never
  // reads two consecutive seeds as identical.
  seedMtimeSeq += 1;
  const stamp = new Date(Date.now() + seedMtimeSeq);
  utimesSync(path, stamp, stamp);
}

const objectEntriesSchema = z.record(z.string(), jsonObjectSchema);
const rawLlmSchema = z.object({
  callSites: objectEntriesSchema.optional(),
  profiles: objectEntriesSchema.optional(),
});

function persistedLlm() {
  return rawLlmSchema.parse(loadRawConfig().llm ?? {});
}

/** Read a persisted profile entry back from the real workspace config file. */
function persistedProfile(name: string): Record<string, unknown> {
  return persistedLlm().profiles?.[name] ?? {};
}

function requireFixtureObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error("Expected an object in the config fixture");
  }
  return value;
}

function fixtureProfiles(): Record<string, unknown> {
  return requireFixtureObject(
    requireFixtureObject(rawConfigFixture.llm).profiles,
  );
}

mock.module("../../providers/registry.js", () => ({
  initializeProviders: async () => {
    initializeProvidersCalls += 1;
  },
}));

mock.module("../../persistence/embeddings/embedding-backend.js", () => ({
  clearEmbeddingBackendCache: () => {
    clearEmbeddingBackendCacheCalls += 1;
  },
}));

import * as allowlistModule from "../../security/secret-allowlist.js";

// Local subset: this test only exercises a single concept row.
const sampleConcepts: MemoryV2ConceptRowRecord[] = sharedSampleConcepts.slice(
  0,
  1,
);

await initializeDb();

const llmContextRoute = ROUTES.find(
  (r) => r.method === "GET" && r.endpoint === "messages/:id/llm-context",
)!;

const conversationLlmContextRoute = ROUTES.find(
  (r) => r.method === "GET" && r.endpoint === "conversations/llm-context",
)!;

const replaceProfileRoute = ROUTES.find(
  (r) => r.operationId === "config_llm_profiles_replace",
)!;

const deleteQueuedMessageRoute = ROUTES.find(
  (r) => r.operationId === "messages_queued_delete",
)!;

const steerQueuedMessageRoute = ROUTES.find(
  (r) => r.operationId === "messages_queued_steer",
)!;

describe("queued message conversation context", () => {
  test("delete accepts the forwarded conversation header when the query is absent", () => {
    expect(() =>
      deleteQueuedMessageRoute.handler({
        pathParams: { id: "request-1" },
        headers: { "x-cadet-conversation-id": "missing-conversation" },
      }),
    ).toThrow("Conversation not found");
  });

  test("steer accepts the forwarded conversation header when the query is absent", () => {
    expect(() =>
      steerQueuedMessageRoute.handler({
        pathParams: { id: "request-1" },
        headers: { "x-cadet-conversation-id": "missing-conversation" },
      }),
    ).toThrow("Conversation not found");
  });
});

function dispatchLlmContext(messageId: string) {
  return llmContextRoute.handler({ pathParams: { id: messageId } });
}

function dispatchConversationLlmContext(queryParams: Record<string, string>) {
  return conversationLlmContextRoute.handler({ queryParams });
}

function clearTables(): void {
  const db = getDb();
  getLogsDb()!.delete(llmRequestLogs).run();
  getMemorySqlite()!.exec(`DELETE FROM memory_v2_activation_logs`);
  db.delete(messages).run();
  db.delete(conversationKeys).run();
  db.delete(conversations).run();
}

function seedConversationAndMessage(args: {
  conversationId: string;
  messageId: string;
  source: string;
  conversationType: ConversationCreateType;
  totalEstimatedCost?: number;
}): void {
  const now = Date.now();
  getDb()
    .insert(conversations)
    .values({
      id: args.conversationId,
      title: null,
      createdAt: now,
      updatedAt: now,
      source: args.source,
      conversationType: args.conversationType,
      ...(args.totalEstimatedCost != null
        ? { totalEstimatedCost: args.totalEstimatedCost }
        : {}),
    })
    .run();
  getDb()
    .insert(messages)
    .values({
      id: args.messageId,
      conversationId: args.conversationId,
      role: "assistant",
      content: "",
      createdAt: now,
      metadata: null,
    })
    .run();
}

function seedRequestLog(
  messageId: string,
  id: string,
  options: { agentLoopExitReason?: string | null } = {},
): void {
  getLogsDb()!
    .insert(llmRequestLogs)
    .values({
      id,
      conversationId: "conv-1",
      messageId,
      provider: "openai",
      requestPayload: JSON.stringify({ model: "gpt-4.1", messages: [] }),
      responsePayload: JSON.stringify({
        choices: [{ message: { content: "hi" } }],
      }),
      createdAt: 1_700_000_000_000,
      ...(options.agentLoopExitReason != null
        ? { agentLoopExitReason: options.agentLoopExitReason }
        : {}),
    })
    .run();
}

function seedRequestLogWithSections(messageId: string, id: string): void {
  getLogsDb()!
    .insert(llmRequestLogs)
    .values({
      id,
      conversationId: "conv-1",
      messageId,
      provider: "openai",
      requestPayload: JSON.stringify({
        model: "gpt-4.1",
        messages: [{ role: "user", content: "hello" }],
      }),
      responsePayload: JSON.stringify({
        choices: [{ message: { content: "hi" } }],
      }),
      createdAt: 1_700_000_000_000,
    })
    .run();
}

function seedConversationKey(
  conversationKey: string,
  conversationId: string,
): void {
  getDb()
    .insert(conversationKeys)
    .values({
      id: `key-${conversationKey}`,
      conversationKey,
      conversationId,
      createdAt: Date.now(),
    })
    .run();
}

describe("GET /v1/conversations/llm-context", () => {
  beforeEach(() => {
    clearTables();
  });

  test("returns all LLM calls for a resolved conversation key", async () => {
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId: "msg-1",
      source: "user",
      conversationType: "standard",
      totalEstimatedCost: 0.42,
    });
    getDb()
      .insert(messages)
      .values({
        id: "msg-2",
        conversationId: "conv-1",
        role: "assistant",
        content: "",
        createdAt: Date.now() + 1,
        metadata: null,
      })
      .run();
    seedConversationAndMessage({
      conversationId: "conv-other",
      messageId: "msg-other",
      source: "user",
      conversationType: "standard",
    });
    seedConversationKey("conv-key", "conv-1");
    seedRequestLog("msg-2", "log-b");
    seedRequestLog("msg-1", "log-a");
    getLogsDb()!
      .insert(llmRequestLogs)
      .values({
        id: "log-other",
        conversationId: "conv-other",
        messageId: "msg-other",
        provider: "openai",
        requestPayload: JSON.stringify({ model: "gpt-4.1", messages: [] }),
        responsePayload: JSON.stringify({
          choices: [{ message: { content: "other" } }],
        }),
        createdAt: 1_700_000_000_001,
      })
      .run();

    const body = LlmContextResponseSchema.parse(
      await dispatchConversationLlmContext({
        conversationKey: "conv-key",
      }),
    );

    expect(body.conversationId).toBe("conv-1");
    expect(body.conversationKey).toBe("conv-key");
    expect(body.conversationKind).toBe("user");
    expect(body.conversationTotalEstimatedCostUsd).toBe(0.42);
    expect(body.logs.map((log) => log.id)).toEqual(["log-a", "log-b"]);
    expect(body.memoryRecall).toBeNull();
    expect(body.memoryV2Activation).toBeNull();
  });

  test("returns an empty inspector response for an unresolved conversation key", async () => {
    const body = LlmContextResponseSchema.parse(
      await dispatchConversationLlmContext({
        conversationKey: "missing-key",
      }),
    );

    expect(body.conversationId).toBeNull();
    expect(body.conversationKey).toBe("missing-key");
    expect(body.logs).toEqual([]);
  });
});

describe("inspector reads when llmRequestLogs.enabled is false", () => {
  const payloadRoute = ROUTES.find(
    (r) => r.operationId === "llm_request_logs_payload_get",
  )!;
  const contextRoute = ROUTES.find(
    (r) => r.operationId === "llm_request_logs_context_get",
  )!;

  beforeEach(() => {
    clearTables();
    rawConfigFixture = {
      llmRequestLogs: { readSource: "local", enabled: false },
    };
    seedRawConfig();
  });

  afterEach(() => {
    // Restore the neutral default so read blocks that rely on it (and don't
    // reset the fixture themselves) aren't polluted by the disabled state.
    rawConfigFixture = {};
    seedRawConfig();
  });

  async function expectDisabled(promise: unknown): Promise<void> {
    // The handler throws a RouteError; assert on its wire-facing fields so the
    // client can key on the stable code / 403 status.
    let thrown: unknown;
    try {
      await promise;
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown).toHaveProperty("code", "LLM_REQUEST_LOGS_DISABLED");
    expect(thrown).toHaveProperty("statusCode", 403);
  }

  test("message llm-context is rejected", async () => {
    await expectDisabled(dispatchLlmContext("msg-1"));
  });

  test("conversation llm-context is rejected", async () => {
    await expectDisabled(
      dispatchConversationLlmContext({ conversationId: "conv-1" }),
    );
  });

  test("single-log payload is rejected", async () => {
    await expectDisabled(payloadRoute.handler({ pathParams: { id: "log-a" } }));
  });

  test("single-log context is rejected", async () => {
    await expectDisabled(contextRoute.handler({ pathParams: { id: "log-a" } }));
  });

  test("reads succeed again once logging is re-enabled", async () => {
    rawConfigFixture = {
      llmRequestLogs: { readSource: "local", enabled: true },
    };
    seedRawConfig();
    // An unresolved conversation key returns an empty inspector response
    // (no throw), proving the disabled guard no longer short-circuits.
    const body = LlmContextResponseSchema.parse(
      await dispatchConversationLlmContext({
        conversationKey: "missing-key",
      }),
    );
    expect(body.logs).toEqual([]);
  });
});

describe("llm-context view=summary", () => {
  beforeEach(() => {
    clearTables();
  });

  function seedConversationWithLog(): void {
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId: "msg-1",
      source: "user",
      conversationType: "standard",
    });
    seedConversationKey("conv-key", "conv-1");
    seedRequestLogWithSections("msg-1", "log-a");
  }

  test("conversation endpoint omits sections in summary view but keeps summary fields", async () => {
    seedConversationWithLog();

    const body = LlmContextResponseSchema.parse(
      await dispatchConversationLlmContext({
        conversationKey: "conv-key",
        view: "summary",
      }),
    );

    expect(body.logs).toHaveLength(1);
    const log = body.logs[0]!;
    expect(log.requestSections).toBeUndefined();
    expect(log.responseSections).toBeUndefined();
    expect(log.id).toBe("log-a");
    expect(log.summary).toBeDefined();
  });

  test("conversation endpoint includes sections by default", async () => {
    seedConversationWithLog();

    const body = LlmContextResponseSchema.parse(
      await dispatchConversationLlmContext({
        conversationKey: "conv-key",
      }),
    );

    expect(Array.isArray(body.logs[0]!.requestSections)).toBe(true);
    expect(Array.isArray(body.logs[0]!.responseSections)).toBe(true);
  });

  test("message endpoint omits sections in summary view", async () => {
    seedConversationWithLog();

    const body = LlmContextResponseSchema.parse(
      await llmContextRoute.handler({
        pathParams: { id: "msg-1" },
        queryParams: { view: "summary" },
      }),
    );

    expect(body.logs).toHaveLength(1);
    expect(body.logs[0]!.requestSections).toBeUndefined();
    expect(body.logs[0]!.responseSections).toBeUndefined();
    expect(body.logs[0]!.summary).toBeDefined();
  });

  test("rejects unknown view values", async () => {
    seedConversationWithLog();

    expect(
      dispatchConversationLlmContext({
        conversationKey: "conv-key",
        view: "compact",
      }),
    ).rejects.toThrow("Invalid view parameter");
  });
});

describe("GET /v1/llm-request-logs/:id/context", () => {
  const logContextRoute = ROUTES.find(
    (r) => r.operationId === "llm_request_logs_context_get",
  )!;

  beforeEach(() => {
    clearTables();
  });

  test("returns the normalized entry with sections for a single log", async () => {
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId: "msg-1",
      source: "user",
      conversationType: "standard",
    });
    seedRequestLogWithSections("msg-1", "log-detail");

    const body = jsonObjectSchema.parse(
      await logContextRoute.handler({
        pathParams: { id: "log-detail" },
      }),
    );

    expect(body.id).toBe("log-detail");
    expect(body.requestPayload).toBeNull();
    expect(body.responsePayload).toBeNull();
    expect(body.summary).toBeDefined();
    expect(Array.isArray(body.requestSections)).toBe(true);
    expect(Array.isArray(body.responseSections)).toBe(true);
  });

  test("throws NotFound for a missing log id", async () => {
    expect(
      logContextRoute.handler({ pathParams: { id: "log-missing" } }),
    ).rejects.toThrow("log not found");
  });
});

describe("GET /v1/messages/:id/llm-context — memoryV2Activation", () => {
  beforeEach(() => {
    clearTables();
  });

  test("returns null memoryV2Activation when no v2 log exists for the turn", async () => {
    const messageId = "msg-no-v2";
    seedRequestLog(messageId, "log-no-v2");

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext(messageId),
    );

    expect(body.memoryV2Activation).toBeNull();
    // Backwards-compat: memoryRecall remains.
    expect(body).toHaveProperty("memoryRecall");
  });

  test("returns the recorded v2 activation log on the response", async () => {
    const conversationId = "conv-v2";
    const messageId = "msg-v2-present";

    seedRequestLog(messageId, "log-v2-present");
    recordMemoryV2ActivationLog({
      conversationId,
      turn: 4,
      mode: "per-turn",
      concepts: sampleConcepts,
      config: sampleConfig,
    });
    backfillMemoryV2ActivationMessageId(conversationId, messageId);

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext(messageId),
    );

    expect(body.memoryV2Activation).not.toBeNull();
    expect(body.memoryV2Activation!.turn).toBe(4);
    expect(body.memoryV2Activation!.mode).toBe("per-turn");
    expect(body.memoryV2Activation!.concepts).toEqual(sampleConcepts);
    expect(body.memoryV2Activation!.config).toEqual(sampleConfig);
    // Backwards-compat: memoryRecall field still present.
    expect(body).toHaveProperty("memoryRecall");
  });
});

describe("GET /v1/messages/:id/llm-context — conversationKind", () => {
  beforeEach(() => {
    clearTables();
  });

  test("returns 'background_memory_consolidation' for memory_v2_consolidation source", async () => {
    seedConversationAndMessage({
      conversationId: "conv-mem-consol",
      messageId: "msg-mem-consol",
      source: "memory_v2_consolidation",
      conversationType: "background",
    });

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-mem-consol"),
    );

    expect(body.conversationKind).toBe("background_memory_consolidation");
    expect(body.logs).toEqual([]);
  });

  test("returns 'background' for non-consolidation background conversations", async () => {
    seedConversationAndMessage({
      conversationId: "conv-bg",
      messageId: "msg-bg",
      source: "memory_consolidation",
      conversationType: "background",
    });

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-bg"),
    );

    expect(body.conversationKind).toBe("background");
  });

  test("returns 'user' for standard conversations", async () => {
    seedConversationAndMessage({
      conversationId: "conv-user",
      messageId: "msg-user",
      source: "user",
      conversationType: "standard",
    });

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-user"),
    );

    expect(body.conversationKind).toBe("user");
  });

  test("falls back to 'user' when the message can't be resolved", async () => {
    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-missing"),
    );

    expect(body.conversationKind).toBe("user");
  });
});

describe("GET /v1/messages/:id/llm-context — conversationTotalEstimatedCostUsd", () => {
  beforeEach(() => {
    clearTables();
  });

  test("returns the conversation's running cost total when present", async () => {
    seedConversationAndMessage({
      conversationId: "conv-with-cost",
      messageId: "msg-with-cost",
      source: "user",
      conversationType: "standard",
      totalEstimatedCost: 1.234,
    });

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-with-cost"),
    );

    expect(body.conversationTotalEstimatedCostUsd).toBeCloseTo(1.234, 5);
  });

  test("returns 0 when the conversation hasn't accrued any cost yet", async () => {
    seedConversationAndMessage({
      conversationId: "conv-no-cost",
      messageId: "msg-no-cost",
      source: "user",
      conversationType: "standard",
    });

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-no-cost"),
    );

    expect(body.conversationTotalEstimatedCostUsd).toBe(0);
  });

  test("returns null when the message can't be resolved to a conversation", async () => {
    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext("msg-missing-cost"),
    );

    expect(body.conversationTotalEstimatedCostUsd).toBeNull();
  });
});

describe("GET /v1/messages/:id/llm-context — agentLoopExitReason", () => {
  beforeEach(() => {
    clearTables();
  });

  test("surfaces the stamped agent_loop_exit_reason on the terminal log", async () => {
    const messageId = "msg-with-exit";
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId,
      source: "user",
      conversationType: "standard",
    });
    // Two logs in the same turn — only the terminal one is stamped.
    seedRequestLog(messageId, "log-non-terminal");
    seedRequestLog(messageId, "log-terminal", {
      agentLoopExitReason: "no_tool_calls",
    });

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext(messageId),
    );

    const byId = new Map(body.logs.map((l) => [l.id, l.agentLoopExitReason]));
    expect(byId.get("log-non-terminal")).toBeNull();
    expect(byId.get("log-terminal")).toBe("no_tool_calls");
  });

  test("returns null when no log in the turn has been stamped", async () => {
    const messageId = "msg-no-exit";
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId,
      source: "user",
      conversationType: "standard",
    });
    seedRequestLog(messageId, "log-unstamped");

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext(messageId),
    );

    expect(body.logs).toHaveLength(1);
    expect(body.logs[0]!.agentLoopExitReason).toBeNull();
  });
});

describe("GET /v1/messages/:id/llm-context — synthetic call_site projection", () => {
  beforeEach(() => {
    clearTables();
  });

  test("projects callSite='syntheticAgentErrorMessage' and the stamped exit reason for a synthetic row", async () => {
    const messageId = "msg-yield";
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId,
      source: "user",
      conversationType: "standard",
    });
    // Mirror what `recordSyntheticAgentErrorMessageLog` writes: synthetic
    // envelope in BOTH payload columns (request = prepared LLM body the
    // loop was about to send; response = the notice text the user saw),
    // `call_site = "syntheticAgentErrorMessage"`, exit reason stamped at
    // insert time.
    getLogsDb()!
      .insert(llmRequestLogs)
      .values({
        id: "log-yield",
        conversationId: "conv-1",
        messageId,
        provider: null,
        requestPayload: JSON.stringify({
          syntheticAgentErrorMessage: {
            exitReason: "budget_yield_unrecovered",
            preparedRequest: { messages: [], maxInputTokensBudget: 200000 },
          },
        }),
        responsePayload: JSON.stringify({
          syntheticAgentErrorMessage: {
            exitReason: "budget_yield_unrecovered",
            noticeText:
              "I tried to compact this but couldn't fit the next step.",
          },
        }),
        createdAt: 1_700_000_000_000,
        agentLoopExitReason: "budget_yield_unrecovered",
        callSite: "syntheticAgentErrorMessage",
      })
      .run();

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext(messageId),
    );

    expect(body.logs).toHaveLength(1);
    const row = body.logs[0]!;
    expect(row.callSite).toBe("syntheticAgentErrorMessage");
    expect(row.agentLoopExitReason).toBe("budget_yield_unrecovered");
    // Frontend branches on `callSite` alone — no separate syntheticEvent
    // field needs to be projected.
    expect(row).not.toHaveProperty("syntheticEvent");
  });

  test("projects callSite='mainAgent' for regular LLM-call rows", async () => {
    const messageId = "msg-regular";
    seedConversationAndMessage({
      conversationId: "conv-1",
      messageId,
      source: "user",
      conversationType: "standard",
    });
    getLogsDb()!
      .insert(llmRequestLogs)
      .values({
        id: "log-regular",
        conversationId: "conv-1",
        messageId,
        provider: "openai",
        requestPayload: JSON.stringify({ model: "gpt-4.1", messages: [] }),
        responsePayload: JSON.stringify({
          choices: [{ message: { content: "hi" } }],
        }),
        createdAt: 1_700_000_000_000,
        callSite: "mainAgent",
      })
      .run();

    const body = LlmContextResponseSchema.parse(
      await dispatchLlmContext(messageId),
    );

    expect(body.logs[0]!.callSite).toBe("mainAgent");
    // No leftover syntheticEvent projection field on regular rows either.
    expect(body.logs[0]!).not.toHaveProperty("syntheticEvent");
  });
});

describe("PUT /v1/config/llm/profiles/:name", () => {
  beforeEach(() => {
    initializeProvidersCalls = 0;
    clearEmbeddingBackendCacheCalls = 0;
    rawConfigFixture = {
      llm: {
        profiles: {
          custom: {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            maxTokens: 32000,
            contextWindow: {
              maxInputTokens: 900000,
              targetBudgetRatio: 0.3,
              summaryBudgetRatio: 0.08,
              overflowRecovery: {
                enabled: true,
                maxAttempts: 4,
              },
            },
            openrouter: {
              only: ["anthropic"],
            },
          },
        },
      },
    };
    seedRawConfig();
  });

  test("owns contextWindow maxInputTokens while preserving non-UI profile leaves", async () => {
    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "openai",
        model: "gpt-5.5",
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    expect(savedProfile.provider).toBe("openai");
    expect(savedProfile.model).toBe("gpt-5.5");
    // The entry replaces verbatim; contextWindow is route-owned — the
    // non-UI leaves survive the write, the UI-owned maxInputTokens does
    // not (it only lands when the body carries it).
    expect(savedProfile.maxTokens).toBeUndefined();
    expect(savedProfile.contextWindow).toEqual({
      targetBudgetRatio: 0.3,
      summaryBudgetRatio: 0.08,
      overflowRecovery: { enabled: true, maxAttempts: 4 },
    });
    expect(savedProfile.openrouter).toEqual({ only: ["anthropic"] });
  });

  test("writes only the replacement contextWindow maxInputTokens override", async () => {
    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "openai",
        model: "gpt-5.5",
        contextWindow: {
          maxInputTokens: 150000,
          summaryBudgetRatio: 0.2,
        },
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    // Only the maxInputTokens override is taken; the non-UI leaves ride
    // from the existing entry.
    expect(savedProfile.contextWindow).toEqual({
      maxInputTokens: 150000,
      targetBudgetRatio: 0.3,
      summaryBudgetRatio: 0.08,
      overflowRecovery: { enabled: true, maxAttempts: 4 },
    });
    expect(savedProfile.openrouter).toEqual({ only: ["anthropic"] });
  });

  test("writes provider_connection when present in body", async () => {
    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "openai",
        provider_connection: "personal-openai",
        model: "gpt-5.5",
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    expect(savedProfile.provider).toBe("openai");
    expect(savedProfile.provider_connection).toBe("personal-openai");
  });

  test("auto-derives provider_connection when omitted from body (Any active)", async () => {
    // Start from a clean connection slate — provider_connections persists
    // across tests in this file, so a leaked openai-personal would otherwise
    // win the derivation.
    getDb().delete(providerConnections).run();
    // The single Cadet Cloud connection serves managed-routable providers.
    createConnection(getDb(), {
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
    });
    // Seed an existing binding so the test starts from a non-empty state.
    requireFixtureObject(fixtureProfiles().custom).provider_connection =
      "stale-openai";
    seedRawConfig();

    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "openai",
        model: "gpt-5.5",
        // provider_connection deliberately omitted — the UI cleared the
        // picker back to "Any active". The route auto-derives an active
        // connection for the provider to prevent stale inheritance during
        // config deep-merge.
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    // No personal openai connection exists, so the route auto-derives the
    // single Cadet Cloud connection for this managed-routable provider.
    expect(savedProfile.provider_connection).toBe("cadet");
  });

  test("Any active derivation skips orphaned legacy *-managed rows", async () => {
    getDb().delete(providerConnections).run();
    // Upgraded workspaces may still carry a legacy openai-managed row (hidden
    // from the list route, deleted by a follow-up migration). It must not be
    // auto-picked — the derivation should bind to `cadet` instead.
    createConnection(getDb(), {
      name: "openai-managed",
      provider: "openai",
      auth: { type: "platform" },
    });
    createConnection(getDb(), {
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
    });

    await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: { provider: "openai", model: "gpt-5.5" },
    });

    const savedProfile = persistedProfile("custom");
    expect(savedProfile.provider_connection).toBe("cadet");
  });

  test("auto-derives provider_connection for BYOK provider (Any active)", async () => {
    // Seed a fireworks connection in the DB.
    createConnection(getDb(), {
      name: "fireworks",
      provider: "fireworks",
      auth: { type: "api_key", credential: "fireworks:api_key" },
    });

    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "fireworks",
        model: "accounts/fireworks/models/llama-v3p1-8b-instruct",
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    expect(savedProfile.provider).toBe("fireworks");
    expect(savedProfile.provider_connection).toBe("fireworks");
  });

  test("auto-creates provider_connection when no connection exists for provider", async () => {
    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4-6",
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    expect(savedProfile.provider).toBe("openrouter");
    expect(savedProfile.provider_connection).toBe("openrouter-personal");

    const conn = getConnection(getDb(), "openrouter-personal");
    expect(conn).not.toBeNull();
    expect(conn!.provider).toBe("openrouter");
    expect(conn!.auth).toEqual({
      type: "api_key",
      credential: "credential/openrouter/api_key",
    });
  });

  test("saves a profile using the minimax provider (regression #32404)", async () => {
    // minimax is exposed as a first-class provider in the catalog, so saving
    // a profile bound to it must pass ProfileEntry validation rather than 400.
    const result = await replaceProfileRoute.handler({
      pathParams: { name: "custom" },
      body: {
        provider: "minimax",
        model: "MiniMax-M2.7",
      },
    });

    expect(result).toEqual({ ok: true });
    const savedProfile = persistedProfile("custom");

    expect(savedProfile.provider).toBe("minimax");
    expect(savedProfile.model).toBe("MiniMax-M2.7");
    expect(savedProfile.provider_connection).toBe("minimax-personal");

    const conn = getConnection(getDb(), "minimax-personal");
    expect(conn).not.toBeNull();
    expect(conn!.provider).toBe("minimax");
  });

  describe("cloud profile guard", () => {
    beforeEach(() => {
      // Seed two managed profiles alongside the existing custom one. A
      // cadet-provider entry under a managed name is read-only except the
      // disabled → active status transition (the up-front route check).
      const profiles = fixtureProfiles();
      profiles["balanced"] = {
        provider: "cadet",
        model: "claude-sonnet-4-6",
        label: "Balanced",
        status: "active",
      };
      seedRawConfig();
    });

    test("rejects label edit on managed balanced profile (invariant)", async () => {
      await expect(
        replaceProfileRoute.handler({
          pathParams: { name: "balanced" },
          body: { label: "My Balanced" },
        }),
      ).rejects.toThrow(
        /Cannot edit cloud profile "balanced" fields \[label\]/,
      );
      // Guard rejects before any write — the seed label is untouched.
      expect(persistedProfile("balanced").label).toBe("Balanced");
    });

    test("rejects disable on managed balanced profile (invariant)", async () => {
      await expect(
        replaceProfileRoute.handler({
          pathParams: { name: "balanced" },
          body: { status: "disabled" },
        }),
      ).rejects.toThrow(
        'Cannot edit cloud profile "balanced". Cloud profiles are read-only',
      );
      // Guard rejects before any write — the seed status is untouched.
      expect(persistedProfile("balanced").status).toBe("active");
    });

    test("re-enables a disabled managed balanced profile, preserving seed fields", async () => {
      requireFixtureObject(fixtureProfiles().balanced).status = "disabled";
      seedRawConfig();

      const result = await replaceProfileRoute.handler({
        pathParams: { name: "balanced" },
        body: { status: "active" },
      });

      expect(result).toEqual({ ok: true });
      const savedProfile = persistedProfile("balanced");

      expect(savedProfile.status).toBe("active");
      // Seed fields preserved.
      expect(savedProfile.provider).toBe("cadet");
      expect(savedProfile.model).toBe("claude-sonnet-4-6");
    });

    // The full commit-time rejection matrix for invariant cloud profiles
    // lives in the cloud profile guard suite below.

    test("rejects provider edit on cloud profile with disallowed-keys error", async () => {
      // The handler is `async`, so synchronous BadRequest throws still
      // surface as a rejected promise; assert via `.rejects.toThrow`.
      await expect(
        replaceProfileRoute.handler({
          pathParams: { name: "balanced" },
          body: { provider: "openai", model: "gpt-5" },
        }),
      ).rejects.toThrow(
        /Cannot edit cloud profile "balanced" fields \[provider, model\]/,
      );
    });

    test("rejects mixed-field bodies without partially applying anything", async () => {
      // Neither label nor maxTokens is writable on a cloud profile — the
      // reject must fire before any write, so the saver is never invoked.
      await expect(
        replaceProfileRoute.handler({
          pathParams: { name: "balanced" },
          body: { label: "Try", maxTokens: 999 },
        }),
      ).rejects.toThrow(
        /Cannot edit cloud profile "balanced" fields \[maxTokens, label\]/,
      );
      // Reject path skips commitConfigWrite entirely — no provider reinit
      // or cache invalidation should fire on a guard rejection.
      expect(initializeProvidersCalls).toBe(0);
      expect(clearEmbeddingBackendCacheCalls).toBe(0);
    });
  });

  describe("commitConfigWrite side effects", () => {
    test("re-enabling a disabled default profile triggers provider reinit + cache invalidation", async () => {
      // Seed a hatch-disabled default profile that the user re-enables — the
      // only status transition the invariant guard permits on a default
      // profile. commitConfigWrite must reinit the provider registry so the
      // status change is reflected in the running daemon immediately, not at
      // the next watcher tick.
      fixtureProfiles()["balanced"] = {
        source: "cloud",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        label: "Balanced",
        status: "disabled",
      };
      seedRawConfig();

      const result = await replaceProfileRoute.handler({
        pathParams: { name: "balanced" },
        body: { status: "active" },
      });

      expect(result).toEqual({ ok: true });
      expect(initializeProvidersCalls).toBe(1);
      expect(clearEmbeddingBackendCacheCalls).toBe(1);
    });

    test("custom profile provider swap triggers provider reinit + cache invalidation", async () => {
      // Custom profile path: provider/model swap on a user-owned profile.
      // Same side-effect contract — registry must reinit so the new
      // provider is wired into the running daemon without restart.
      const result = await replaceProfileRoute.handler({
        pathParams: { name: "custom" },
        body: {
          provider: "openai",
          model: "gpt-5.5",
        },
      });

      expect(result).toEqual({ ok: true });
      expect(initializeProvidersCalls).toBe(1);
      expect(clearEmbeddingBackendCacheCalls).toBe(1);
    });
  });
});

describe("PATCH /v1/config fallbackProfile write protection", () => {
  const patchRoute = ROUTES.find((r) => r.operationId === "config_patch")!;

  beforeEach(() => {
    initializeProvidersCalls = 0;
    clearEmbeddingBackendCacheCalls = 0;
    rawConfigFixture = {
      llm: {
        profiles: {
          custom: { provider: "anthropic", model: "claude-sonnet-4-6" },
          backup: { provider: "anthropic", model: "claude-sonnet-4-6" },
        },
      },
    };
    seedRawConfig();
  });

  test("rejects a custom fallbackProfile without writing", async () => {
    await expect(
      patchRoute.handler({
        body: { llm: { profiles: { custom: { fallbackProfile: "backup" } } } },
      }),
    ).rejects.toThrow(/Automatic fallbacks are code-owned/);
    expect(persistedProfile("custom").fallbackProfile).toBeUndefined();
    expect(initializeProvidersCalls).toBe(0);
  });

  test("rejects a custom pointer at a cloud backup name", async () => {
    await expect(
      patchRoute.handler({
        body: {
          llm: {
            profiles: { custom: { fallbackProfile: "balanced-backup" } },
          },
        },
      }),
    ).rejects.toThrow(/Automatic fallbacks are code-owned/);
    expect(persistedProfile("custom").fallbackProfile).toBeUndefined();
    expect(initializeProvidersCalls).toBe(0);
  });
});

describe("profile writes are schema-canonical", () => {
  beforeEach(() => {
    rawConfigFixture = {
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-8" },
        profiles: {
          partial: {
            model: "claude-haiku-4-5-20251001",
            futureField: "keep-me",
          },
        },
      },
    };
    seedRawConfig();
  });

  test("unknown profile keys are stripped by the schema parse", async () => {
    const configSetRoute = ROUTES.find((r) => r.operationId === "config_set")!;
    await configSetRoute.handler({
      body: { path: "llm.profiles.partial.maxTokens", value: 999 },
    });
    const saved = persistedProfile("partial");
    expect(saved.futureField).toBeUndefined();
    expect(saved.maxTokens).toBe(999);
  });
});

describe("call-site override writes stay sparse", () => {
  const configPatchRoute = ROUTES.find(
    (r) => r.operationId === "config_patch",
  )!;

  const savedCallSites = () => persistedLlm().callSites ?? {};

  beforeEach(() => {
    rawConfigFixture = {
      llm: {
        // The schema's superRefine rejects a call site that references an
        // undefined profile, so the fixtures define the ones they point at.
        profiles: {
          mine: {
            source: "user",
            provider: "anthropic",
            model: "claude-sonnet",
          },
          old: {
            source: "user",
            provider: "anthropic",
            model: "claude-sonnet",
          },
        },
      },
    };
    seedRawConfig();
  });

  // The resolver layers `CALL_SITE_DEFAULTS` under the workspace entry, so a
  // written entry carries only what the user chose. Copying shipped tuning in
  // here would freeze a snapshot that later changes to call-site-defaults.ts
  // could never reach.
  test("a bare { profile } entry is written verbatim, without shipped tuning", async () => {
    await configPatchRoute.handler({
      body: {
        llm: {
          callSites: {
            memoryRouter: { profile: "mine", provider: null, model: null },
            commitMessage: { profile: "mine", provider: null, model: null },
          },
        },
      },
    });
    const memoryRouter = savedCallSites().memoryRouter!;
    expect(memoryRouter.profile).toBe("mine");
    expect("contextWindow" in memoryRouter).toBe(false);
    const commitMessage = savedCallSites().commitMessage!;
    expect(commitMessage.profile).toBe("mine");
    expect("maxTokens" in commitMessage).toBe(false);
    expect("effort" in commitMessage).toBe(false);
  });

  test("explicit patch values are still written", async () => {
    await configPatchRoute.handler({
      body: {
        llm: {
          callSites: { commitMessage: { profile: "mine", maxTokens: 500 } },
        },
      },
    });
    const saved = savedCallSites().commitMessage!;
    expect(saved.maxTokens).toBe(500);
    // Not copied from the shipped default: the resolver supplies it.
    expect("temperature" in saved).toBe(false);
  });

  test("an existing entry's own customization is preserved", async () => {
    rawConfigFixture = {
      llm: {
        profiles: {
          mine: {
            source: "user",
            provider: "anthropic",
            model: "claude-sonnet",
          },
          old: {
            source: "user",
            provider: "anthropic",
            model: "claude-sonnet",
          },
        },
        callSites: { recall: { profile: "old", maxTokens: 200 } },
      },
    };
    seedRawConfig();
    await configPatchRoute.handler({
      body: {
        llm: {
          callSites: {
            recall: { profile: "mine", provider: null, model: null },
          },
        },
      },
    });
    const saved = savedCallSites().recall!;
    expect(saved.profile).toBe("mine");
    expect(saved.maxTokens).toBe(200);
  });

  test("deleting an entry (null) removes it", async () => {
    rawConfigFixture = {
      llm: { callSites: { recall: { profile: "old" } } },
    };
    seedRawConfig();
    await configPatchRoute.handler({
      body: { llm: { callSites: { recall: null } } },
    });
    expect(savedCallSites().recall).toBeUndefined();
  });
});

describe("sparse services.stt patch provider seeding", () => {
  const configPatchRoute = ROUTES.find(
    (r) => r.operationId === "config_patch",
  )!;

  const savedServices = () =>
    objectEntriesSchema.parse(loadRawConfig().services ?? {});

  beforeEach(() => {
    // No services.stt block: exactly the sparse state where the web
    // language picker's hot-apply patch would otherwise persist a
    // provider-less stt block. The tts block is the canary for the
    // LUM-2758 failure family (a validation reset wipes it too).
    rawConfigFixture = {
      services: { tts: { provider: "elevenlabs" } },
    };
    seedRawConfig();
  });

  test("language-only patch onto a config with no stt block seeds the effective provider", async () => {
    const effectiveProvider = getConfig().services.stt.provider;

    await configPatchRoute.handler({
      body: { services: { stt: { language: "hi" } } },
    });

    const stt = savedServices().stt!;
    expect(stt.language).toBe("hi");
    expect(stt.provider).toBe(effectiveProvider);
    // The persisted block validates, so the language round-trips through
    // the parsed config instead of tripping the salvage ladder.
    const parsed = getConfig().services;
    expect(parsed.stt.language).toBe("hi");
    expect(parsed.stt.provider).toBe(effectiveProvider);
    // Unrelated tts settings survive: no services-section reset happened.
    expect(savedServices().tts).toMatchObject({ provider: "elevenlabs" });
  });

  test("language patch onto a config that has a provider is a pure merge", async () => {
    rawConfigFixture = {
      services: { stt: { provider: "xai" }, tts: { provider: "elevenlabs" } },
    };
    seedRawConfig();

    await configPatchRoute.handler({
      body: { services: { stt: { language: "hi" } } },
    });

    const stt = savedServices().stt!;
    expect(stt.provider).toBe("xai");
    expect(stt.language).toBe("hi");
  });

  test("non-language stt patch without a provider is seeded too", async () => {
    // The schema requires a provider whenever the stt block exists, so the
    // seed covers every sparse stt write, not just language.
    const effectiveProvider = getConfig().services.stt.provider;

    await configPatchRoute.handler({
      body: { services: { stt: { providers: { deepgram: {} } } } },
    });

    const stt = savedServices().stt!;
    expect(stt.provider).toBe(effectiveProvider);
    expect(stt.providers).toEqual({ deepgram: {} });
  });

  test("a patch not touching stt leaves the materialized block intact", async () => {
    await configPatchRoute.handler({
      body: { heartbeat: { activeHoursStart: 9 } },
    });

    // The merge base is the parsed config, whose stt block carries the
    // schema default — complete and provider-backed, so the LUM-2758
    // salvage family (a sparse invented block) cannot occur.
    expect(savedServices().stt).toMatchObject({ language: "multi" });
    expect(typeof savedServices().stt!.provider).toBe("string");
    expect(savedServices().tts).toMatchObject({ provider: "elevenlabs" });
  });

  test("a config_set language write onto a sparse config seeds the provider", async () => {
    // The CLI leaf-write path (`assistant config set services.stt.language`)
    // creates the stt block via setNestedValue; the same seed that guards
    // PATCH keeps its persisted block schema-valid.
    const configSetRoute = ROUTES.find((r) => r.operationId === "config_set")!;
    const effectiveProvider = getConfig().services.stt.provider;

    await configSetRoute.handler({
      body: { path: "services.stt.language", value: "hi" },
    });

    const stt = savedServices().stt!;
    expect(stt.language).toBe("hi");
    expect(stt.provider).toBe(effectiveProvider);
    const parsed = getConfig().services;
    expect(parsed.stt.language).toBe("hi");
    expect(savedServices().tts).toMatchObject({ provider: "elevenlabs" });
  });

  test("a config_set onto a config with a provider leaves it untouched", async () => {
    rawConfigFixture = {
      services: { stt: { provider: "xai" }, tts: { provider: "elevenlabs" } },
    };
    seedRawConfig();
    const configSetRoute = ROUTES.find((r) => r.operationId === "config_set")!;

    await configSetRoute.handler({
      body: { path: "services.stt.language", value: "hi" },
    });

    const stt = savedServices().stt!;
    expect(stt.provider).toBe("xai");
    expect(stt.language).toBe("hi");
  });
});

describe("config GET serves profiles verbatim", () => {
  const configGetRoute = ROUTES.find((r) => r.operationId === "config_get")!;
  const configPatchRoute = ROUTES.find(
    (r) => r.operationId === "config_patch",
  )!;

  type WireProfiles = Record<string, Record<string, unknown>>;

  function wireProfiles(body: unknown): WireProfiles {
    return z
      .object({ llm: z.object({ profiles: objectEntriesSchema }) })
      .parse(body).llm.profiles;
  }

  beforeEach(() => {
    rawConfigFixture = {
      llm: {
        profiles: {
          balanced: {
            source: "cloud",
            provider: "fireworks",
            model: "accounts/fireworks/models/glm-5p2",
            label: "Balanced",
            status: "active",
          },
          "jev-managed": {
            source: "cloud",
            provider: "together",
            model: "zai-org/GLM-5.2",
            label: "Jev",
            status: "active",
          },
          "cost-optimized": {
            source: "user",
            provider: "anthropic",
            model: "claude-haiku-4-5",
          },
          custom: {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
          },
        },
      },
    };
    seedRawConfig();
  });

  test("GET /v1/config resolves selection defaults without persisting them", async () => {
    const before = structuredClone(rawConfigFixture);
    expect(await configGetRoute.handler({})).toMatchObject({
      llm: { activeProfile: "balanced" },
    });
    expect(rawConfigFixture).toEqual(before);
  });

  test("GET /v1/config returns profile entries verbatim — no wire-only flags stamped", async () => {
    // Managed-ness reads off the
    // entry's own `source`, and capabilities come from the profiles API
    // (`GET inference/profiles`), not from flags stamped here.
    const body = await configGetRoute.handler({});
    const profiles = wireProfiles(body);

    expect(profiles.balanced!.provider).toBe("fireworks");
    expect(profiles.balanced!.model).toBe("accounts/fireworks/models/glm-5p2");
    expect(profiles.custom!.provider).toBe("anthropic");
    for (const profile of Object.values(profiles)) {
      expect(profile).not.toHaveProperty("invariant");
      expect(profile).not.toHaveProperty("supportsVision");
    }
  });

  test("GET /v1/config response schema documents llmRequestLogs — the inspector gate reads it", () => {
    // The web hides its Inspect affordances off this very subtree (aligned
    // with the master switch that stops the underlying data from being
    // recorded at all), so the spec has to keep documenting it. Picked
    // schemas strip unknown keys, so the block surviving a parse IS the
    // documentation proof.
    const body = configGetRoute.responseBody!;
    if (!("parse" in body)) {
      throw new Error("config_get should advertise a bare Zod response schema");
    }
    const parsed = body.parse({ llmRequestLogs: { enabled: false } });
    expect(parsed).toMatchObject({ llmRequestLogs: { enabled: false } });
  });

  test("GET /v1/config returns the raw llmRequestLogs block verbatim", async () => {
    rawConfigFixture = { llmRequestLogs: { enabled: false } };
    seedRawConfig();
    const body = await configGetRoute.handler({});
    expect(body).toMatchObject({ llmRequestLogs: { enabled: false } });
  });

  test("PATCH /v1/config response serves profiles verbatim and never persists wire-only keys", async () => {
    const body = await configPatchRoute.handler({
      body: { memory: { enabled: true } },
    });
    const profiles = wireProfiles(body);
    for (const profile of Object.values(profiles)) {
      expect(profile).not.toHaveProperty("invariant");
      expect(profile).not.toHaveProperty("supportsVision");
    }

    const savedProfiles = persistedLlm().profiles;
    expect(savedProfiles).toBeDefined();
    for (const profile of Object.values(savedProfiles!)) {
      expect(profile).not.toHaveProperty("invariant");
      expect(profile).not.toHaveProperty("supportsVision");
    }
  });
});

describe("provider labels follow the open-string Zod schema", () => {
  const configPatchRoute = ROUTES.find(
    (r) => r.operationId === "config_patch",
  )!;

  test("a pre-existing unknown provider does not block unrelated writes", async () => {
    // Read tolerance means a stored entry-name provider is legal on disk;
    // re-validating it on every write would make all later settings saves
    // fail with no in-product repair path.
    rawConfigFixture = {
      llm: {
        profiles: {
          work: {
            source: "user",
            provider: "anthropic-work",
            model: "claude-opus-4-8",
          },
        },
      },
    };
    seedRawConfig();

    await configPatchRoute.handler({
      body: { llm: { callSites: { mainAgent: { maxTokens: 2048 } } } },
    });

    const llm = persistedLlm();
    expect(llm.callSites?.mainAgent?.maxTokens).toBe(2048);
    expect(llm.profiles?.work?.provider).toBe("anthropic-work");
  });

  test("a new provider label is accepted by the schema", async () => {
    rawConfigFixture = { llm: {} };
    seedRawConfig();
    await configPatchRoute.handler({
      body: {
        llm: {
          profiles: {
            work: {
              source: "user",
              provider: "anthropic-work",
              model: "claude-opus-4-8",
            },
          },
        },
      },
    });
    expect(persistedProfile("work").provider).toBe("anthropic-work");
  });
});

describe("ingress URL writes through the generic config routes", () => {
  const configPatchRoute = ROUTES.find(
    (r) => r.operationId === "config_patch",
  )!;
  const configSetRoute = ROUTES.find((r) => r.operationId === "config_set")!;

  const TUNNEL_URL = "https://assistant-1.example.ts.net";
  const OTHER_URL = "https://assistant-2.example.ts.net";
  const LAST_TUNNEL = { provider: "tailscale", publicBaseUrl: TUNNEL_URL };

  const savedIngress = () =>
    jsonObjectSchema.parse(loadRawConfig().ingress ?? {});

  beforeEach(() => {
    // `assistant config set ingress.publicBaseUrl <url>` is what the webhook
    // diagnostics tell users to run when their tunnel address changed, so it
    // has to leave the same clean state the settings route does.
    rawConfigFixture = {
      ingress: {
        publicBaseUrl: TUNNEL_URL,
        assistantId: "assistant-1",
        lastTunnel: LAST_TUNNEL,
      },
    };
    seedRawConfig();
  });

  test("a config_set retarget drops the tunnel records", async () => {
    await configSetRoute.handler({
      body: { path: "ingress.publicBaseUrl", value: OTHER_URL },
    });

    const ingress = savedIngress();
    expect(ingress.publicBaseUrl).toBe(OTHER_URL);
    expect(ingress.assistantId).toBeUndefined();
    expect(ingress.lastTunnel).toBeUndefined();
  });

  test("a config_set of the same URL keeps them", async () => {
    await configSetRoute.handler({
      body: { path: "ingress.publicBaseUrl", value: `${TUNNEL_URL}/` },
    });

    const ingress = savedIngress();
    expect(ingress.assistantId).toBe("assistant-1");
    expect(ingress.lastTunnel).toEqual(LAST_TUNNEL);
  });

  test("a config_set of another ingress key keeps them", async () => {
    await configSetRoute.handler({
      body: { path: "ingress.enabled", value: false },
    });

    const ingress = savedIngress();
    expect(ingress.assistantId).toBe("assistant-1");
    expect(ingress.lastTunnel).toEqual(LAST_TUNNEL);
  });

  test("a config_patch retarget drops the tunnel records", async () => {
    await configPatchRoute.handler({
      body: { ingress: { publicBaseUrl: OTHER_URL } },
    });

    const ingress = savedIngress();
    expect(ingress.publicBaseUrl).toBe(OTHER_URL);
    expect(ingress.assistantId).toBeUndefined();
    expect(ingress.lastTunnel).toBeUndefined();
  });

  test("a config_patch that leaves the URL alone keeps them", async () => {
    await configPatchRoute.handler({
      body: { ingress: { enabled: false } },
    });

    const ingress = savedIngress();
    expect(ingress.assistantId).toBe("assistant-1");
    expect(ingress.lastTunnel).toEqual(LAST_TUNNEL);
  });
});

describe("config writes to a per-agent acp entry", () => {
  const patchRoute = ROUTES.find((r) => r.operationId === "config_patch")!;
  const setRoute = ROUTES.find((r) => r.operationId === "config_set")!;

  beforeEach(() => {
    rawConfigFixture = {
      acp: {
        agents: {
          claude: { command: "claude-agent-acp", args: [], model: "opus" },
        },
      },
    };
    seedRawConfig();
  });

  function agentEntry(
    raw: Record<string, unknown>,
    id = "claude",
  ): Record<string, unknown> {
    const acp = jsonObjectSchema.parse(raw.acp);
    const agents = objectEntriesSchema.parse(acp.agents);
    return agents[id]!;
  }

  test("a nulled per-agent model is dropped on both write paths", async () => {
    await patchRoute.handler({
      body: { acp: { agents: { claude: { model: null } } } },
    });

    const patched = agentEntry(loadRawConfig());
    expect("model" in patched).toBe(false);
    expect(patched.command).toBe("claude-agent-acp");
    expect(AssistantConfigSchema.safeParse(loadRawConfig()).success).toBe(true);

    seedRawConfig();
    await setRoute.handler({
      body: { path: "acp.agents.claude.model", value: null },
    });

    expect("model" in agentEntry(loadRawConfig())).toBe(false);
    expect(AssistantConfigSchema.safeParse(loadRawConfig()).success).toBe(true);
    expect(getConfig().acp.agents.claude?.model).toBeUndefined();
  });

  test("a nulled per-agent command is dropped on both write paths", async () => {
    await setRoute.handler({
      body: { path: "acp.agents.claude.command", value: null },
    });

    expect("command" in agentEntry(loadRawConfig())).toBe(false);
    expect(AssistantConfigSchema.safeParse(loadRawConfig()).success).toBe(true);
    expect(getConfig().acp.agents.claude?.command).toBeUndefined();

    seedRawConfig();
    await patchRoute.handler({
      body: { acp: { agents: { claude: { command: null } } } },
    });

    const patched = agentEntry(loadRawConfig());
    expect("command" in patched).toBe(false);
    expect(patched.model).toBe("opus");
    expect(AssistantConfigSchema.safeParse(loadRawConfig()).success).toBe(true);
    expect(getConfig().acp.agents.claude?.command).toBeUndefined();
  });

  test("a nulled command on an id with no bundled profile is rejected", async () => {
    rawConfigFixture = {
      acp: { agents: { mine: { command: "my-acp", args: [] } } },
    };
    seedRawConfig();

    // The agents refinement requires a command for an id with no bundled
    // profile; the schema-validated write rejects instead of persisting a
    // config whose next load would salvage-drop the whole acp section.
    await expect(
      setRoute.handler({
        body: { path: "acp.agents.mine.command", value: null },
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(agentEntry(loadRawConfig(), "mine").command).toBe("my-acp");
  });

  test("a model set on a bare bundled entry survives the next load", async () => {
    rawConfigFixture = {};
    seedRawConfig();

    await setRoute.handler({
      body: { path: "acp.agents.claude.model", value: "sonnet" },
    });

    const entry = agentEntry(loadRawConfig());
    expect("command" in entry).toBe(false);
    expect(AssistantConfigSchema.safeParse(loadRawConfig()).success).toBe(true);
    expect(getConfig().acp.agents.claude?.model).toBe("sonnet");
  });
});

describe("persisted chat settings", () => {
  const getRoute = ROUTES.find((r) => r.operationId === "config_get")!;
  const patchRoute = ROUTES.find((r) => r.operationId === "config_patch")!;
  const setRoute = ROUTES.find((r) => r.operationId === "config_set")!;

  beforeEach(() => {
    initializeProvidersCalls = 0;
    clearEmbeddingBackendCacheCalls = 0;
    rawConfigFixture = {
      conversations: {
        skipAutoRetitling: true,
      },
      notifications: { newMessageEnabled: false, futureOption: "keep" },
      maxStepsPerSession: 75,
    };
    seedRawConfig();
    invalidateConfigCache();
  });

  const writers = ["PATCH", "SET", "canonical"] as const;
  async function writeSetting(
    writer: (typeof writers)[number],
    path: string,
    value: unknown,
  ): Promise<unknown> {
    if (writer === "SET") {
      return setRoute.handler({ body: { path, value } });
    }
    const raw = writer === "canonical" ? loadRawConfig() : {};
    setNestedValue(raw, path, value);
    return writer === "PATCH"
      ? patchRoute.handler({ body: raw })
      : commitConfigWrite(raw, "test");
  }

  for (const writer of writers) {
    test.each([
      { conversations: false },
      { conversations: [] },
      { conversations: null },
      { conversations: { autoArchive: "legacy" } },
      { notifications: "legacy" },
      { notifications: [] },
      { notifications: null },
      { notifications: { newMessageEnabled: "false" } },
      { notifications: { newMessageEnabled: null } },
    ])(
      `${writer} unrelated writes succeed over malformed sections: %j`,
      async (legacy) => {
        rawConfigFixture = { ...legacy, maxStepsPerSession: 75 };
        seedRawConfig();
        invalidateConfigCache();

        await writeSetting(writer, "maxStepsPerSession", 100);

        // The loader's read-time recovery cleans malformed sections before
        // the merge, so no malformed value can block an unrelated write;
        // schema-canonical saves materialize defaults around what the user
        // set (the PATCH/SET writers heal the section, canonical rides).
        expect(loadRawConfig()).toMatchObject({ maxStepsPerSession: 100 });
        expect(initializeProvidersCalls).toBe(1);
        expect(clearEmbeddingBackendCacheCalls).toBe(1);
      },
    );

    test(`${writer} can repair one leaf without changing other legacy values`, async () => {
      rawConfigFixture = {
        notifications: { newMessageEnabled: "false" },
        maxStepsPerSession: 75,
      };
      seedRawConfig();
      invalidateConfigCache();

      await writeSetting(writer, "notifications.newMessageEnabled", true);

      expect(loadRawConfig()).toMatchObject({
        notifications: { newMessageEnabled: true },
      });
    });

    test.each<[string, unknown]>([
      ["conversations", []],
      ["notifications.newMessageEnabled", "true"],
      ["notifications.newMessageEnabled", 1],
    ])(
      `${writer} rejects changed invalid settings at %s over legacy config`,
      async (path, value) => {
        rawConfigFixture = {
          conversations: false,
          notifications: { newMessageEnabled: "false" },
          maxStepsPerSession: 75,
        };
        seedRawConfig();
        invalidateConfigCache();
        const configPath = join(
          process.env.CADET_WORKSPACE_DIR!,
          "config.json",
        );
        const originalBytes = readFileSync(configPath, "utf-8");

        await expect(writeSetting(writer, path, value)).rejects.toMatchObject({
          statusCode: 400,
        });

        expect(readFileSync(configPath, "utf-8")).toBe(originalBytes);
        expect(initializeProvidersCalls).toBe(0);
        expect(clearEmbeddingBackendCacheCalls).toBe(0);
      },
    );
  }

  test("PATCH resets only the explicitly nulled legacy leaf", async () => {
    rawConfigFixture = {
      notifications: { newMessageEnabled: null },
    };
    seedRawConfig();
    invalidateConfigCache();

    await patchRoute.handler({
      body: { notifications: { newMessageEnabled: null } },
    });

    // Nulled leaves reset to the schema default on the canonical save (the
    // read-time recovery had already cleaned the stored nulls).
    expect(getConfig().notifications.newMessageEnabled).toBe(true);
  });

  test("sparse GET returns the fully materialized typed config with effective chat settings", async () => {
    rawConfigFixture = {};
    seedRawConfig();
    invalidateConfigCache();
    const result = await getRoute.handler({});
    expect(result).toMatchObject({
      conversations: {
        skipAutoRetitling: false,
      },
      notifications: { newMessageEnabled: true },
    });
    // Materialization is wire-only: nothing is written back to disk.
    expect(loadRawConfig()).not.toHaveProperty("conversations");
    expect(loadRawConfig()).not.toHaveProperty("notifications");
  });

  test("partial PATCH persists, reloads, and publishes config invalidation", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });
    try {
      const result = await patchRoute.handler({
        body: { conversations: { skipAutoRetitling: true } },
      });
      expect(result).toMatchObject({
        conversations: {
          skipAutoRetitling: true,
        },
        notifications: { newMessageEnabled: false },
        maxStepsPerSession: 75,
      });
      expect(loadRawConfig()).toMatchObject({
        maxStepsPerSession: 75,
        conversations: {
          skipAutoRetitling: true,
        },
        notifications: { newMessageEnabled: false },
      });
      invalidateConfigCache();
      expect(getConfig().conversations.skipAutoRetitling).toBe(true);
      expect(getConfig().notifications.newMessageEnabled).toBe(false);
      expect(await getRoute.handler({})).toEqual(result);
      expect(initializeProvidersCalls).toBe(1);
      expect(clearEmbeddingBackendCacheCalls).toBe(1);
      await waitFor(() =>
        received.some((event) => event.message.type === "sync_changed"),
      );
      expect(received.map((event) => event.message)).toContainEqual({
        type: "sync_changed",
        tags: ["assistant:self:config"],
      });
    } finally {
      subscription.dispose();
    }
  });

  test("PATCH null leaves restore defaults and preserve sibling values", async () => {
    const result = await patchRoute.handler({
      body: {
        notifications: { newMessageEnabled: null },
      },
    });
    expect(result).toMatchObject({
      conversations: {
        skipAutoRetitling: true,
      },
      notifications: { newMessageEnabled: true },
    });
    // The nulled leaves restore to the schema defaults on the canonical
    // save; the unknown sibling key (futureOption) doesn't persist.
    expect(getConfig().notifications.newMessageEnabled).toBe(true);
    expect(
      "futureOption" in jsonObjectSchema.parse(loadRawConfig().conversations),
    ).toBe(false);
  });

  test.each([{ conversations: null, notifications: null }])(
    "PATCH null subtrees restore defaults: %j",
    async (body) => {
      const result = await patchRoute.handler({ body });
      expect(result).toMatchObject({
        notifications: { newMessageEnabled: true },
      });
      // The nulled subtrees restore to the schema defaults on the canonical
      // save — the same values a fresh read would materialize.
      expect(getConfig().notifications.newMessageEnabled).toBe(true);
    },
  );

  test.each([
    { conversations: false },
    { notifications: "off" },
    { notifications: { newMessageEnabled: 0 } },
  ])(
    "invalid PATCH leaves saved config and runtime unchanged: %j",
    async (body) => {
      const original = loadRawConfig();
      await expect(patchRoute.handler({ body })).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(loadRawConfig()).toEqual(original);
      expect(initializeProvidersCalls).toBe(0);
      expect(clearEmbeddingBackendCacheCalls).toBe(0);
    },
  );

  test.each([false, "legacy", [], null])(
    "PATCH null resets a malformed stored notifications subtree: %j",
    async (notifications) => {
      rawConfigFixture = {
        conversations: { skipAutoRetitling: true },
        notifications,
        maxStepsPerSession: 75,
      };
      seedRawConfig();
      invalidateConfigCache();

      const result = await patchRoute.handler({
        body: { notifications: null },
      });

      expect(result).toMatchObject({
        conversations: {
          skipAutoRetitling: true,
        },
        notifications: { newMessageEnabled: true },
      });
      // The valid legacy values ride; the malformed subtree heals to the
      // schema defaults on the canonical save.
      expect(loadRawConfig()).toMatchObject({
        conversations: { skipAutoRetitling: true },
        maxStepsPerSession: 75,
      });
    },
  );

  test.each([false, "legacy", [], null])(
    "PATCH null resets malformed stored settings sections: %j",
    async (value) => {
      rawConfigFixture = {
        conversations: value,
        notifications: value,
        maxStepsPerSession: 75,
      };
      seedRawConfig();
      invalidateConfigCache();

      const result = await patchRoute.handler({
        body: { conversations: null, notifications: null },
      });

      expect(result).toMatchObject({
        notifications: { newMessageEnabled: true },
      });
      expect(loadRawConfig()).toMatchObject({ maxStepsPerSession: 75 });
    },
  );

  test("SET persists valid preferences through the same writer", async () => {
    await setRoute.handler({
      body: { path: "notifications.newMessageEnabled", value: true },
    });
    expect(getConfig().notifications.newMessageEnabled).toBe(true);
    // Schema-canonical saves strip keys the schema doesn't know.
    expect(
      "futureOption" in jsonObjectSchema.parse(loadRawConfig().notifications),
    ).toBe(false);
  });

  test.each([
    ["notifications.newMessageEnabled", "false"],
    ["notifications", null],
  ])("invalid SET %s is rejected before saving", async (path, value) => {
    const original = loadRawConfig();
    await expect(
      setRoute.handler({ body: { path, value } }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(loadRawConfig()).toEqual(original);
    expect(initializeProvidersCalls).toBe(0);
  });

  test("canonical config writes reject invalid settings", async () => {
    const original = loadRawConfig();
    await expect(
      commitConfigWrite(
        { ...original, notifications: { newMessageEnabled: null } },
        "test",
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(loadRawConfig()).toEqual(original);
    expect(initializeProvidersCalls).toBe(0);
  });
});

/**
 * Daemon-side tests for the `config_set` and `config_allowlist_validate`
 * IPC routes. Exercises input validation + error handling on the route
 * handlers directly (Codex review feedback on PR #30262).
 */

// ---------------------------------------------------------------------------
// Mocks for handleSetConfig's transitive deps
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Spy on the allowlist module so we can drive throw / return paths
// ---------------------------------------------------------------------------

let mockAllowlistResult:
  | {
      kind: "ok";
      value: Array<{ index: number; pattern: string; message: string }> | null;
    }
  | { kind: "throw"; error: Error } = { kind: "ok", value: null };

// Spy on the REAL module so the route's import binding hits the spy; the
// implementation reads `mockAllowlistResult` live, so per-test edits land
// without resetting the spy.
spyOn(allowlistModule, "validateAllowlistFile").mockImplementation(() => {
  if (mockAllowlistResult.kind === "throw") {
    throw mockAllowlistResult.error;
  }
  return mockAllowlistResult.value;
});

/**
 * Replace the workspace config.json with exactly `config`. The route under
 * test edits the raw file wholesale, so each test starts from a complete
 * known file state rather than composing per-key seeds. Bumps the mtime
 * monotonically so the loader's file-signature cache re-reads (same trick as
 * helpers/set-config.ts).
 */
let mtimeSeq = 0;
function writeRawConfig(config: Record<string, unknown>): void {
  const path = join(process.env.CADET_WORKSPACE_DIR!, "config.json");
  writeFileSync(path, JSON.stringify(config));
  mtimeSeq += 1;
  const stamp = new Date(Date.now() + mtimeSeq);
  utimesSync(path, stamp, stamp);
}

const configSetRoute = ROUTES.find((r) => r.operationId === "config_set")!;
const allowlistRoute = ROUTES.find(
  (r) => r.operationId === "config_allowlist_validate",
)!;

// ---------------------------------------------------------------------------
// config_set request validation
// ---------------------------------------------------------------------------

describe("config_set route - request validation", () => {
  test("rejects body with missing value field (P2 - Codex)", async () => {
    // Body has a path but no value key — would otherwise pass `undefined`
    // through setNestedValue and silently drop the key on save.
    await expect(
      configSetRoute.handler({ body: { path: "foo.bar" } }),
    ).rejects.toThrow(BadRequestError);
    await expect(
      configSetRoute.handler({ body: { path: "foo.bar" } }),
    ).rejects.toThrow("`value` is required");
  });

  test("accepts body with explicit null value", async () => {
    writeRawConfig({
      heartbeat: { timezone: "America/New_York" },
    });
    const result = await configSetRoute.handler({
      body: { path: "heartbeat.timezone", value: null },
    });
    expect(result).toEqual({ ok: true });
    const heartbeat = jsonObjectSchema.parse(loadRawConfig().heartbeat);
    expect(heartbeat.timezone).toBeNull();
  });

  test("rejects body missing path field", async () => {
    await expect(
      configSetRoute.handler({ body: { value: "foo" } }),
    ).rejects.toThrow(BadRequestError);
  });

  test("rejects body that is not a plain object", async () => {
    await expect(
      handleSetConfigByKey({
        body: null,
      }),
    ).rejects.toThrow(BadRequestError);
    await expect(
      handleSetConfigByKey({
        body: [],
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("accepts a normal scalar set and writes to raw config", async () => {
    writeRawConfig({});
    const result = await configSetRoute.handler({
      body: { path: "calls.enabled", value: true },
    });
    expect(result).toEqual({ ok: true });
    const calls = jsonObjectSchema.parse(loadRawConfig().calls);
    expect(calls.enabled).toBe(true);
  });

  test("preserves user profiles and custom settings when setting unrelated key", async () => {
    writeRawConfig({
      llm: {
        activeProfile: "my-custom-profile",
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
          },
          "my-custom-profile": {
            provider: "anthropic",
            model: "claude-opus-4-6",
            maxTokens: 32000,
          },
        },
      },
      memory: {
        embeddings: { provider: "openai" },
      },
    });
    const result = await configSetRoute.handler({
      body: {
        path: "memory.cleanup.llmRequestLogRetentionMs",
        value: 86400000,
      },
    });
    expect(result).toEqual({ ok: true });

    const saved = loadRawConfig();
    const llm = jsonObjectSchema.parse(saved.llm);
    expect(llm.activeProfile).toBe("my-custom-profile");

    const profiles = jsonObjectSchema.parse(llm.profiles);
    expect(profiles["my-custom-profile"]).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-6",
      maxTokens: 32000,
    });
    expect(profiles.balanced).toEqual({
      provider: "cadet",
      model: "claude-sonnet-4-6",
    });

    const memory = jsonObjectSchema.parse(saved.memory);
    expect(jsonObjectSchema.parse(memory.embeddings).provider).toBe("openai");
    expect(
      jsonObjectSchema.parse(memory.cleanup).llmRequestLogRetentionMs,
    ).toBe(86400000);
  });

  test("preserves all top-level keys when setting a nested path", async () => {
    writeRawConfig({
      llm: { default: { provider: "anthropic" } },
      calls: { enabled: true },
      heartbeat: { activeHoursStart: 9, activeHoursEnd: 22 },
    });
    await configSetRoute.handler({
      body: { path: "memory.cleanup.conversationRetentionDays", value: 30 },
    });
    const saved = loadRawConfig();
    // The write is schema-canonical: the parse materializes section defaults
    // around what the user set. The contract under test — a nested set may
    // not drop or mangle unrelated top-level keys — is asserted leaf-wise.
    expect(jsonObjectSchema.parse(saved.llm).default).toEqual({
      provider: "anthropic",
    });
    expect(jsonObjectSchema.parse(saved.calls).enabled).toBe(true);
    const heartbeat = jsonObjectSchema.parse(saved.heartbeat);
    expect(heartbeat.activeHoursStart).toBe(9);
    expect(heartbeat.activeHoursEnd).toBe(22);
  });
});

// ---------------------------------------------------------------------------
// config_allowlist_validate error handling
// ---------------------------------------------------------------------------

describe("config_allowlist_validate route - error handling", () => {
  test("returns parseError when validateAllowlistFile throws (P3 - Codex)", () => {
    mockAllowlistResult = {
      kind: "throw",
      error: new SyntaxError("Unexpected token } in JSON at position 42"),
    };

    const result = jsonObjectSchema.parse(allowlistRoute.handler({}));
    expect(result.exists).toBe(true);
    expect(result.parseError).toContain("Unexpected token");
    expect(result.errors).toEqual([]);
  });

  test("returns { exists: false } when file is absent", () => {
    mockAllowlistResult = { kind: "ok", value: null };
    const result = jsonObjectSchema.parse(allowlistRoute.handler({}));
    expect(result.exists).toBe(false);
  });

  test("returns { exists: true, errors } when file is valid", () => {
    mockAllowlistResult = { kind: "ok", value: [] };
    const result = jsonObjectSchema.parse(allowlistRoute.handler({}));
    expect(result.exists).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("returns { exists: true, errors } with details when patterns are invalid", () => {
    mockAllowlistResult = {
      kind: "ok",
      value: [{ index: 0, pattern: "(", message: "Unterminated group" }],
    };
    const result = jsonObjectSchema.parse(allowlistRoute.handler({}));
    expect(result.exists).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors).toMatchObject([{ message: "Unterminated group" }]);
  });
});

describe("MCP config secret boundary", () => {
  let seededRawText = "";

  function configJsonPath(): string {
    return join(process.env.CADET_WORKSPACE_DIR!, "config.json");
  }

  function mcpJsonPath(): string {
    return join(process.env.CADET_WORKSPACE_DIR!, "mcp.json");
  }

  function seedRawConfig(raw: Record<string, unknown>): void {
    seededRawText = JSON.stringify(raw);
    mkdirSync(process.env.CADET_WORKSPACE_DIR!, { recursive: true });
    writeRawConfig(raw);
  }

  function seedWorkspaceMcp(document: unknown): void {
    writeFileSync(mcpJsonPath(), JSON.stringify(document, null, 2) + "\n");
  }

  function committedRaw(): Record<string, unknown> | null {
    const text = readFileSync(configJsonPath(), "utf8");
    if (text === seededRawText) {
      return null;
    }
    return jsonObjectSchema.parse(JSON.parse(text));
  }

  function findRoute(operationId: string) {
    const route = ROUTES.find((r) => r.operationId === operationId);
    if (!route) {
      throw new Error(`Route not found: ${operationId}`);
    }
    return route;
  }

  const configGetRoute = findRoute("config_get");
  const configPatchRoute = findRoute("config_patch");

  beforeEach(() => {
    seedRawConfig({});
    rmSync(mcpJsonPath(), { force: true });
  });

  test("config_get serves no mcp subtree — workspace mcp.json headers never reach the config wire", () => {
    seedWorkspaceMcp({
      mcpServers: {
        remote: {
          type: "streamable-http",
          url: "https://mcp.example.com",
          headers: {
            Authorization: "Bearer mcp-secret",
            "X-API-Key": "mcp-api-secret",
          },
        },
      },
    });

    const result = jsonObjectSchema.parse(configGetRoute.handler({}));

    expect(JSON.stringify(result)).not.toContain("mcp-secret");
    expect(JSON.stringify(result)).not.toContain("mcp-api-secret");
    expect(result.mcp).toBeUndefined();
  });

  test("config_get drops leftover config.json mcp so its headers cannot leak", () => {
    seedRawConfig({
      mcp: {
        servers: {
          remote: {
            transport: {
              type: "streamable-http",
              url: "https://mcp.example.com",
              headers: { Authorization: "Bearer leftover-secret" },
            },
          },
        },
      },
    });

    const result = jsonObjectSchema.parse(configGetRoute.handler({}));

    expect(JSON.stringify(result)).not.toContain("leftover-secret");
    expect(result.mcp).toBeUndefined();
  });

  test("config_get ignores workspace mcp.json even when a server is named headers", () => {
    seedWorkspaceMcp({
      mcpServers: {
        headers: {
          type: "streamable-http",
          url: "https://mcp.example.com",
        },
      },
    });

    const result = jsonObjectSchema.parse(configGetRoute.handler({}));

    expect(result.mcp).toBeUndefined();
  });

  test("config_get ignores workspace mcp.json env vars (the MCP API serves them)", () => {
    seedWorkspaceMcp({
      mcpServers: {
        local: {
          type: "stdio",
          command: "npx",
          env: {
            headers: "not-a-transport-header",
          },
        },
      },
    });

    const result = jsonObjectSchema.parse(configGetRoute.handler({}));

    expect(result.mcp).toBeUndefined();
  });

  test("config_patch strips MCP transport headers so generic writes cannot persist plaintext credentials", async () => {
    const result = await configPatchRoute.handler({
      body: {
        mcp: {
          servers: {
            remote: {
              transport: {
                type: "streamable-http",
                url: "https://mcp.example.com",
                headers: { Authorization: "Bearer mcp-secret" },
              },
            },
          },
        },
      },
    });

    // `mcp` is not an AssistantConfigSchema key: the write's schema parse
    // strips it, so the secret never reaches disk — and the response
    // echoes no such subtree either.
    expect(committedRaw()?.mcp).toBeUndefined();
    expect(result).not.toHaveProperty("mcp");
  });

  test("config_patch strips mcp so a full-config round trip cannot write it back", async () => {
    const result = await configPatchRoute.handler({
      body: {
        mcp: {
          servers: {
            headers: {
              transport: {
                type: "streamable-http",
                url: "https://mcp.example.com",
              },
            },
          },
        },
      },
    });

    expect(committedRaw()?.mcp).toBeUndefined();
    expect(result).not.toHaveProperty("mcp");
  });

  test("config_set drops MCP server writes", async () => {
    const result = await configSetRoute.handler({
      body: {
        path: "mcp.servers",
        value: {
          remote: {
            transport: {
              type: "streamable-http",
              url: "https://mcp.example.com",
            },
          },
        },
      },
    });

    expect(result).toEqual({ ok: true });
    expect(committedRaw()?.mcp).toBeUndefined();
  });

  test("config_set drops direct MCP transport header paths", async () => {
    const result = await configSetRoute.handler({
      body: {
        path: "mcp.servers.remote.transport.headers.Authorization",
        value: "Bearer mcp-secret",
      },
    });

    expect(result).toEqual({ ok: true });
    expect(committedRaw()?.mcp).toBeUndefined();
  });
});

/**
 * Contract and authorization for deleting a queued message.
 *
 * Two things this pins:
 *
 * 1. **Terminal event.** A queued row that is cancelled never runs, so no
 *    `message_dequeued` is ever coming for it. `message_queued_deleted` is the
 *    only signal that closes it out, and it must reach the message's event
 *    sink (the hub, for HTTP sends) rather than only the caller that issued
 *    the DELETE.
 * 2. **Scoping.** The removal is scoped both ways: to the named conversation's
 *    own queue, and to the actor principal that enqueued the message. Every
 *    subscriber sees every `message_queued` ack, so requestIds are not secrets
 *    and cannot stand in for authorization. The caller identity is normalized
 *    exactly as the send path normalizes it before recording
 *    `sourceActorPrincipalId`, or the two disagree and a legitimate cancel is
 *    refused.
 */

describe("queued message deletion", () => {
  const registered: string[] = [];

  interface QueuedFixture {
    requestId: string;
    clientMessageId?: string;
    sourceActorPrincipalId?: string;
    metadata?: Record<string, unknown>;
  }

  /**
   * Register a live conversation holding `items`, and return the events its
   * queued messages publish. The delete path reads the in-memory registry and
   * touches no persistence, so a queue-only stand-in exercises the real code.
   */
  function seedConversation(
    conversationId: string,
    items: QueuedFixture[],
  ): { events: AssistantEvent[]; queue: MessageQueue } {
    const events: AssistantEvent[] = [];
    const queue = new MessageQueue();
    for (const item of items) {
      queue.push({
        content: `content for ${item.requestId}`,
        attachments: [],
        requestId: item.requestId,
        onEvent: (event: AssistantEvent) => {
          events.push(event);
        },
        sentAt: Date.now(),
        clientMessageId: item.clientMessageId,
        sourceActorPrincipalId: item.sourceActorPrincipalId,
        metadata: item.metadata,
      });
    }
    const conversation = {
      conversationId,
      queue,
      removeQueuedMessage: (requestId: string) =>
        queue.removeByRequestId(requestId),
    };
    setConversation(conversationId, asConversation(conversation));
    registered.push(conversationId);
    return { events, queue };
  }

  function dispatchDelete(args: {
    conversationId: string;
    requestId: string;
    actorPrincipalId?: string;
  }) {
    return Promise.resolve(
      deleteQueuedMessageRoute.handler({
        pathParams: { id: args.requestId },
        queryParams: { conversationId: args.conversationId },
        headers:
          args.actorPrincipalId !== undefined
            ? { "x-cadet-actor-principal-id": args.actorPrincipalId }
            : {},
      }),
    );
  }

  afterEach(() => {
    for (const conversationId of registered.splice(0)) {
      deleteConversation(conversationId);
    }
    delete process.env.DISABLE_HTTP_AUTH;
  });

  describe("queued message delete: terminal event", () => {
    test("a deleted queued message publishes message_queued_deleted with its nonce", async () => {
      const { events, queue } = seedConversation("conv-delete-1", [
        { requestId: "r1", clientMessageId: "nonce-1" },
        { requestId: "r2" },
      ]);

      expect(
        await dispatchDelete({
          conversationId: "conv-delete-1",
          requestId: "r1",
        }),
      ).toEqual({ ok: true, conversationId: "conv-delete-1", requestId: "r1" });

      expect(events).toEqual([
        {
          type: "message_queued_deleted",
          conversationId: "conv-delete-1",
          requestId: "r1",
          clientMessageId: "nonce-1",
        },
      ]);
      // Only the named message left the queue.
      expect(queue.length).toBe(1);
      expect(queue.peek(0)?.requestId).toBe("r2");
    });

    test("the nonce is omitted when the sender minted none", async () => {
      const { events } = seedConversation("conv-delete-2", [
        { requestId: "r1" },
      ]);

      await dispatchDelete({
        conversationId: "conv-delete-2",
        requestId: "r1",
      });

      expect(events).toEqual([
        {
          type: "message_queued_deleted",
          conversationId: "conv-delete-2",
          requestId: "r1",
        },
      ]);
    });

    test("a hidden send is removed without publishing a terminal event", async () => {
      const { events, queue } = seedConversation("conv-delete-3", [
        { requestId: "r1", metadata: { hidden: true } },
      ]);

      await dispatchDelete({
        conversationId: "conv-delete-3",
        requestId: "r1",
      });

      // Hidden sends never got a queued ack and render no client row, so there
      // is nothing to close out.
      expect(events).toEqual([]);
      expect(queue.length).toBe(0);
    });

    test("a delete that finds nothing publishes nothing", async () => {
      const { events, queue } = seedConversation("conv-delete-4", [
        { requestId: "r1" },
      ]);

      await expect(
        dispatchDelete({
          conversationId: "conv-delete-4",
          requestId: "r-absent",
        }),
      ).rejects.toThrow("Queued message not found");
      expect(events).toEqual([]);
      expect(queue.length).toBe(1);
    });
  });

  describe("queued message delete: conversation scoping", () => {
    test("a requestId from another conversation does not delete across the boundary", async () => {
      const owner = seedConversation("conv-scope-owner", [{ requestId: "r1" }]);
      const bystander = seedConversation("conv-scope-bystander", [
        { requestId: "r2" },
      ]);

      await expect(
        dispatchDelete({
          conversationId: "conv-scope-bystander",
          requestId: "r1",
        }),
      ).rejects.toThrow("Queued message not found");

      expect(owner.queue.length).toBe(1);
      expect(bystander.queue.length).toBe(1);
      expect(owner.events).toEqual([]);
      expect(bystander.events).toEqual([]);
    });

    test("an unknown conversation is reported as such, not as a missing message", async () => {
      await expect(
        dispatchDelete({ conversationId: "conv-absent", requestId: "r1" }),
      ).rejects.toThrow("Conversation not found");
    });

    test("conversationId is required", async () => {
      await expect(
        Promise.resolve(
          deleteQueuedMessageRoute.handler({ pathParams: { id: "r1" } }),
        ),
      ).rejects.toThrow("Missing required parameter: conversationId");
    });
  });

  describe("queued message delete: actor scoping", () => {
    test("a different actor principal cannot cancel someone else's queued message", async () => {
      const { events, queue } = seedConversation("conv-actor-1", [
        { requestId: "r1", sourceActorPrincipalId: "actor-owner" },
      ]);

      await expect(
        dispatchDelete({
          conversationId: "conv-actor-1",
          requestId: "r1",
          actorPrincipalId: "actor-bystander",
        }),
      ).rejects.toThrow("sent by a different user");

      // Left intact, and no terminal event went out: the row is still pending.
      expect(queue.length).toBe(1);
      expect(events).toEqual([]);
    });

    test("the enqueuing actor principal can cancel its own queued message", async () => {
      const { events, queue } = seedConversation("conv-actor-2", [
        { requestId: "r1", sourceActorPrincipalId: "actor-owner" },
      ]);

      await dispatchDelete({
        conversationId: "conv-actor-2",
        requestId: "r1",
        actorPrincipalId: "actor-owner",
      });

      expect(queue.length).toBe(0);
      expect(events.map((event) => event.type)).toEqual([
        "message_queued_deleted",
      ]);
    });

    test("a caller with no actor principal is the guardian by construction", async () => {
      const { queue } = seedConversation("conv-actor-3", [
        { requestId: "r1", sourceActorPrincipalId: "actor-owner" },
      ]);

      // Local/IPC and service principals carry no actorPrincipalId; the CLI
      // must keep being able to cancel a queued message.
      await dispatchDelete({ conversationId: "conv-actor-3", requestId: "r1" });

      expect(queue.length).toBe(0);
    });

    test("a daemon-internal enqueue with no recorded requester stays cancellable", async () => {
      const { queue } = seedConversation("conv-actor-4", [{ requestId: "r1" }]);

      // Agent wakes, subagent notifications and surface actions have no
      // enqueuing actor to compare against.
      await dispatchDelete({
        conversationId: "conv-actor-4",
        requestId: "r1",
        actorPrincipalId: "actor-bystander",
      });

      expect(queue.length).toBe(0);
    });
  });

  describe("queued message delete: caller identity normalization", () => {
    test("a padded principal still matches the recorded requester", async () => {
      const { queue } = seedConversation("conv-normalize-1", [
        { requestId: "r1", sourceActorPrincipalId: "actor-owner" },
      ]);

      // Sibling handlers in this layer all trim the header; without that the
      // padded value is a distinct id and the owner's own cancel 403s.
      await dispatchDelete({
        conversationId: "conv-normalize-1",
        requestId: "r1",
        actorPrincipalId: "  actor-owner  ",
      });

      expect(queue.length).toBe(0);
    });

    test("a whitespace-only principal is treated as absent, not as an id", async () => {
      const { queue } = seedConversation("conv-normalize-2", [
        { requestId: "r1", sourceActorPrincipalId: "actor-owner" },
      ]);

      await dispatchDelete({
        conversationId: "conv-normalize-2",
        requestId: "r1",
        actorPrincipalId: "   ",
      });

      expect(queue.length).toBe(0);
    });

    test("the dev-bypass principal does not 403 against a resolved guardian id", async () => {
      // Under DISABLE_HTTP_AUTH the send path stores the REAL local guardian
      // principal (`resolveActorPrincipalIdForLocalGuardian` translates the
      // synthetic `dev-bypass` before enqueue), so a delete that compared the
      // raw header would never match and every local-dev cancel would 403.
      process.env.DISABLE_HTTP_AUTH = "true";
      const { queue } = seedConversation("conv-dev-bypass", [
        { requestId: "r1", sourceActorPrincipalId: "guardian-principal-abc" },
      ]);

      await dispatchDelete({
        conversationId: "conv-dev-bypass",
        requestId: "r1",
        actorPrincipalId: "dev-bypass",
      });

      expect(queue.length).toBe(0);
    });

    test("a real principal is untouched by the dev-bypass translation", async () => {
      process.env.DISABLE_HTTP_AUTH = "true";
      const { queue } = seedConversation("conv-dev-bypass-real", [
        { requestId: "r1", sourceActorPrincipalId: "actor-owner" },
      ]);

      // Only the literal `dev-bypass` principal is translated, so auth-disabled
      // mode is not itself an authorization bypass.
      await expect(
        dispatchDelete({
          conversationId: "conv-dev-bypass-real",
          requestId: "r1",
          actorPrincipalId: "actor-bystander",
        }),
      ).rejects.toThrow("sent by a different user");

      expect(queue.length).toBe(1);
    });
  });
});

describe("cloud profile guard", () => {
  let defaultRawConfig: ReturnType<typeof makeDefaultRawConfig>;
  let seededRawText = "";
  function seedGuardConfig(raw: Record<string, unknown>) {
    rawConfigFixture = raw;
    seedRawConfig();
    seededRawText = JSON.stringify(raw);
  }
  /** The raw config a route commit persisted, or null when nothing was saved. */
  function committedRaw(): Record<string, unknown> | null {
    const text = readFileSync(
      join(process.env.CADET_WORKSPACE_DIR!, "config.json"),
      "utf8",
    );
    if (text === seededRawText) {
      return null;
    }
    return jsonObjectSchema.parse(JSON.parse(text));
  }

  function makeDefaultRawConfig(): {
    llm: { profiles: Record<string, Record<string, unknown>> };
  } {
    return {
      llm: {
        profiles: {
          "quality-optimized": {
            provider: "cadet",
            model: "claude-sonnet-4-6",
          },
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
          },
          "cost-optimized": {
            provider: "cadet",
            model: "claude-sonnet-4-6",
          },
          "my-custom": { provider: "openai", model: "gpt-4o" },
        },
      },
    };
  }

  const replaceRoute = ROUTES.find(
    (r) => r.operationId === "config_llm_profiles_replace",
  )!;

  const patchRoute = ROUTES.find((r) => r.operationId === "config_patch")!;

  const setRoute = ROUTES.find((r) => r.operationId === "config_set")!;

  beforeEach(() => {
    getDb().delete(providerConnections).run();
    defaultRawConfig = makeDefaultRawConfig();
    seedGuardConfig(defaultRawConfig);
    initializeProvidersCalls = 0;
  });

  function expectNothingCommitted(): void {
    expect(committedRaw()).toBeNull();
    expect(initializeProvidersCalls).toBe(0);
  }

  function expectOneCommitCycle(): void {
    expect(committedRaw()).not.toBeNull();
    expect(initializeProvidersCalls).toBe(1);
  }

  function savedLlm() {
    return jsonObjectSchema.parse(jsonObjectSchema.parse(committedRaw()).llm);
  }

  function savedProfiles(): Record<string, unknown> {
    const llm = savedLlm();
    return jsonObjectSchema.parse(llm.profiles);
  }

  function savedProfile(name: string): Record<string, unknown> {
    return jsonObjectSchema.parse(savedProfiles()[name]);
  }

  describe("partial default-provider config", () => {
    for (const provider of ["cadet", "chatgpt"]) {
      test(`timezone PATCH accepts a model-less ${provider} default`, async () => {
        seedGuardConfig({ llm: { default: { provider } } });
        await patchRoute.handler({
          body: { ui: { userTimezone: "America/New_York" } },
        });
        const saved = z
          .looseObject({
            ui: z.looseObject({ userTimezone: z.string() }),
            llm: z.looseObject({
              default: z.looseObject({
                provider: z.string(),
                model: z.string().optional(),
              }),
            }),
          })
          .parse(committedRaw());
        expect(saved.ui.userTimezone).toBe("America/New_York");
        expect(saved.llm.default).toEqual({ provider });
        expectOneCommitCycle();
      });
      test(`PATCH can select ${provider} as default without a model`, async () => {
        seedGuardConfig({});
        await patchRoute.handler({ body: { llm: { default: { provider } } } });
        expect(
          z
            .looseObject({
              llm: z.looseObject({
                default: z.looseObject({ provider: z.string() }),
              }),
            })
            .parse(committedRaw()).llm.default,
        ).toEqual({ provider });
      });
    }
    test("Zod rejects a default model with the wrong type", async () => {
      await expect(
        patchRoute.handler({
          body: {
            llm: { default: { provider: "cadet", model: 42 } },
          },
        }),
      ).rejects.toThrow(/model|expected string/i);
      expectNothingCommitted();
    });
  });

  // ---------------------------------------------------------------------------
  // PUT /v1/config/llm/profiles/:name — replace inference profile
  // ---------------------------------------------------------------------------

  describe("PUT /v1/config/llm/profiles/:name — cloud profile guard", () => {
    test("rejects provider/model edits to quality-optimized", async () => {
      await expect(
        replaceRoute.handler({
          pathParams: { name: "quality-optimized" },
          body: { provider: "openai", model: "gpt-4o" },
        }),
      ).rejects.toThrow(
        'Cannot edit cloud profile "quality-optimized" fields [provider, model]. ' +
          "Cloud profiles are read-only (a disabled profile can be re-enabled); " +
          "duplicate to a custom profile to customize.",
      );
    });

    test("rejects edits to balanced", async () => {
      await expect(
        replaceRoute.handler({
          pathParams: { name: "balanced" },
          body: { provider: "openai", model: "gpt-4o" },
        }),
      ).rejects.toThrow(BadRequestError);
    });

    test("rejects edits to cost-optimized", async () => {
      await expect(
        replaceRoute.handler({
          pathParams: { name: "cost-optimized" },
          body: { provider: "openai", model: "gpt-4o" },
        }),
      ).rejects.toThrow(BadRequestError);
    });

    test("allows edits to custom-balanced (user-owned)", async () => {
      const result = await replaceRoute.handler({
        pathParams: { name: "custom-balanced" },
        body: { provider: "openai", model: "gpt-4o" },
      });
      expect(result).toEqual({ ok: true });
      expect(committedRaw()).not.toBeNull();
    });

    test("allows edits to a user-defined profile", async () => {
      const result = await replaceRoute.handler({
        pathParams: { name: "my-custom" },
        body: { provider: "openai", model: "gpt-4o" },
      });
      expect(result).toEqual({ ok: true });
      expect(committedRaw()).not.toBeNull();
    });

    test("accepts routing identities on the replace path without deriving a connection", async () => {
      const result = await replaceRoute.handler({
        pathParams: { name: "my-custom" },
        body: { provider: "cadet", model: "claude-opus-4-8" },
      });
      expect(result).toEqual({ ok: true });
      expect(savedProfile("my-custom")).toMatchObject({
        provider: "cadet",
        model: "claude-opus-4-8",
      });
      expect(savedProfile("my-custom")?.provider_connection).toBeUndefined();
    });

    test("Zod rejects invalid fields in a replacement profile", async () => {
      await expect(
        replaceRoute.handler({
          pathParams: { name: "my-custom" },
          body: { provider: "cadet", model: "claude-opus-4-8", maxTokens: 0 },
        }),
      ).rejects.toThrow(/expected number to be >0/);
      expect(committedRaw()).toBeNull();
    });

    test("rejects a routing identity in a raw call-site fragment without a model", async () => {
      await expect(
        patchRoute.handler({
          body: { llm: { callSites: { mainAgent: { provider: "chatgpt" } } } },
        }),
      ).rejects.toThrow(/requires an explicit model/);
      expect(committedRaw()).toBeNull();
    });

    // -------------------------------------------------------------------------
    // Null-as-clear sentinel: clients send `{ label: null }` or
    // `{ status: null }` to clear a cloud profile's overrides back to the
    // seed defaults. The Zod `ProfileEntry` schema accepts null for both
    // fields. Every managed name is invariant, so on managed-source entries
    // only the status clear is allowed (re-enable) — every other field is
    // frozen at commit time.
    // -------------------------------------------------------------------------

    test("PUT { label: null } on a cloud profile is rejected (label is frozen)", async () => {
      seedGuardConfig({
        llm: {
          profiles: {
            balanced: {
              provider: "cadet",
              model: "claude-sonnet-4-6",
              label: "My Custom Name",
            },
          },
        },
      });
      await expect(
        replaceRoute.handler({
          pathParams: { name: "balanced" },
          body: { label: null },
        }),
      ).rejects.toThrow('Cannot edit cloud profile "balanced" fields [label]');
      expectNothingCommitted();
    });

    test("PUT on the code-owned latency profile is rejected, status re-enable included", async () => {
      // Fast fronts live voice, so it takes no writes at all: the re-enable
      // escape hatch the other cloud profiles keep would persist a stub that
      // never governs what the name resolves to.
      seedGuardConfig({ llm: { profiles: {} } });

      for (const body of [
        { label: "Zippy" },
        { status: "active" as const },
        { status: null },
      ]) {
        await expect(
          replaceRoute.handler({
            pathParams: { name: "latency-optimized" },
            body,
          }),
        ).rejects.toThrow(
          'Profile "latency-optimized" is code-owned and cannot be edited.',
        );
      }
      expectNothingCommitted();
    });

    test("PUT on a cloud backup profile is rejected as code-owned", async () => {
      // Backups are code-owned too, and they carry no on-disk entry, so the
      // code-owned rejection has to win over the availability gate: reporting
      // "not currently available" would be wrong for a profile the picker
      // lists and the user can select.
      seedGuardConfig({ llm: { profiles: {} } });

      for (const name of [
        "balanced-backup",
        "quality-optimized-backup",
        "cost-optimized-backup",
        "latency-optimized-backup",
      ]) {
        for (const body of [
          { label: "Zippy" },
          { status: "active" as const },
          { status: null },
        ]) {
          await expect(
            replaceRoute.handler({ pathParams: { name }, body }),
          ).rejects.toThrow(
            `Profile "${name}" is code-owned and cannot be edited.`,
          );
        }
      }
      expectNothingCommitted();
    });

    test("PUT { status: null } on cloud profile clears status (back to active-by-absence)", async () => {
      seedGuardConfig({
        llm: {
          profiles: {
            "quality-optimized": {
              provider: "cadet",
              model: "claude-sonnet-4-6",
              status: "disabled",
            },
          },
        },
      });
      const result = await replaceRoute.handler({
        pathParams: { name: "quality-optimized" },
        body: { status: null },
      });
      expect(result).toEqual({ ok: true });
      const profile = savedProfile("quality-optimized");
      expect("status" in profile).toBe(false);
      expect(profile.provider).toBe("cadet");
      expect(profile.model).toBe("claude-sonnet-4-6");
    });

    test("PUT { topP } on a cloud profile is rejected (topP is frozen)", async () => {
      seedGuardConfig({
        llm: {
          profiles: {
            balanced: {
              provider: "cadet",
              model: "claude-sonnet-4-6",
            },
          },
        },
      });
      await expect(
        replaceRoute.handler({
          pathParams: { name: "balanced" },
          body: { topP: 0.9 },
        }),
      ).rejects.toThrow('Cannot edit cloud profile "balanced" fields [topP]');
      expectNothingCommitted();
    });

    test("PUT { topP: null } on a cloud profile is rejected (frozen even when clearing)", async () => {
      seedGuardConfig({
        llm: {
          profiles: {
            balanced: {
              provider: "cadet",
              model: "claude-sonnet-4-6",
              topP: 0.7,
            },
          },
        },
      });
      await expect(
        replaceRoute.handler({
          pathParams: { name: "balanced" },
          body: { topP: null },
        }),
      ).rejects.toThrow('Cannot edit cloud profile "balanced" fields [topP]');
      expectNothingCommitted();
    });

    test("PUT { label: '' } on cloud profile still rejected by `.min(1)`", async () => {
      // `.nullable()` only widens the type to accept null — empty strings
      // still fail the min-length check, which is correct: an empty string
      // would persist as a literal "" override, not the clear-to-seed
      // intent. Clients must send `null` to clear.
      await expect(
        replaceRoute.handler({
          pathParams: { name: "balanced" },
          body: { label: "" },
        }),
      ).rejects.toThrow(BadRequestError);
    });
  });

  // ---------------------------------------------------------------------------
  // PATCH /v1/config — cloud profile deletion guard
  // ---------------------------------------------------------------------------

  describe("PATCH /v1/config — cloud profile deletion guard", () => {
    test("allows deletion of custom-balanced via null (user-owned)", async () => {
      const result = await patchRoute.handler({
        body: { llm: { profiles: { "custom-balanced": null } } },
      });
      expect(result).toHaveProperty("llm");
    });

    test("allows deletion of a user-defined profile via null", async () => {
      const result = await patchRoute.handler({
        body: { llm: { profiles: { "my-custom": null } } },
      });
      expect(result).toHaveProperty("llm");
    });

    test("allows non-profile config patches", async () => {
      const result = await patchRoute.handler({
        body: { someOtherKey: "value" },
      });
      expect(result).toHaveProperty("llm");
    });

    test("clears stale Tunnel ownership when manually patching public base URL", async () => {
      seedGuardConfig({
        ingress: {
          publicBaseUrl: "https://stale-tunnel.example.test",
          publicBaseUrlManagedBy: "tunnel",
        },
      });

      const result = await patchRoute.handler({
        body: {
          ingress: { publicBaseUrl: "https://manual.example.test" },
        },
      });

      expect(result).toHaveProperty("ingress");
      const ingress = jsonObjectSchema.parse(
        jsonObjectSchema.parse(committedRaw()).ingress,
      );
      expect(ingress.publicBaseUrl).toBe("https://manual.example.test");
      expect(ingress.publicBaseUrlManagedBy).toBe("tunnel");
      expect("lastTunnel" in ingress).toBe(false);
      expect("pairingTunnel" in ingress).toBe(false);
      expect("assistantId" in ingress).toBe(false);
    });

    test("allows patches that modify a cloud profile (non-null)", async () => {
      const result = await patchRoute.handler({
        body: {
          llm: {
            profiles: { "quality-optimized": { provider: "anthropic" } },
          },
        },
      });
      expect(result).toHaveProperty("llm");
    });

    test("allows deletion of a managed cloud entry via null (re-seeded on boot)", async () => {
      seedGuardConfig({
        llm: {
          profiles: {
            "jev-managed": {
              provider: "cadet",
              model: "claude-sonnet-4-6",
            },
          },
        },
      });
      const result = await patchRoute.handler({
        body: { llm: { profiles: { "jev-managed": null } } },
      });
      expect(result).toHaveProperty("llm");
    });
  });

  // ---------------------------------------------------------------------------
  // commitConfigWrite — cloud-profile invariant guard
  //
  // Every cloud profile name (balanced, quality-optimized, cost-optimized,
  // jev-managed) is read-only to every config-write route while its on-disk entry
  // is managed-source; the only writable transition is re-enabling a disabled
  // profile. A user-owned entry sharing a cloud name is not locked. Enforced
  // point, so PATCH, SET, and PUT are all covered by the same checks.
  // ---------------------------------------------------------------------------

  describe("cloud-profile invariant guard — rejected writes", () => {
    test("PATCH overwriting balanced with a string is rejected", async () => {
      await expect(
        patchRoute.handler({
          body: { llm: { profiles: { balanced: "junk" } } },
        }),
      ).rejects.toThrow("expected object, received string");
      expectNothingCommitted();
    });

    test("PATCH overwriting balanced with an array is rejected", async () => {
      await expect(
        patchRoute.handler({
          body: { llm: { profiles: { balanced: ["disabled"] } } },
        }),
      ).rejects.toThrow("expected object, received array");
      expectNothingCommitted();
    });

    // SET flows through the same commitConfigWrite guard as PATCH, so the
    // per-field matrix above isn't repeated per route — one rejection per
    // route proves the wiring. PUT rejects non-re-enable managed bodies at its
    // own gate, before the commit guard.
    test("PUT { status: 'disabled' } on balanced is rejected", async () => {
      await expect(
        replaceRoute.handler({
          pathParams: { name: "balanced" },
          body: { status: "disabled" },
        }),
      ).rejects.toThrow(
        'Cannot edit cloud profile "balanced". Cloud profiles are read-only',
      );
      expectNothingCommitted();
    });

    test("PATCH { status: 'weird' } on balanced is rejected (junk status)", async () => {
      await expect(
        patchRoute.handler({
          body: { llm: { profiles: { balanced: { status: "weird" } } } },
        }),
      ).rejects.toThrow("llm.profiles.balanced.status: Invalid option");
      expectNothingCommitted();
    });

    test("SET llm.profiles.balanced.status = 123 is rejected (junk status)", async () => {
      await expect(
        setRoute.handler({
          body: { path: "llm.profiles.balanced.status", value: 123 },
        }),
      ).rejects.toThrow("llm.profiles.balanced.status: Invalid option");
      expectNothingCommitted();
    });
  });

  describe("default-profile invariant guard — allowed writes", () => {
    test("PATCH re-enables a disabled cloud profile (BYOK re-enable)", async () => {
      defaultRawConfig.llm.profiles.balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const result = await patchRoute.handler({
        body: { llm: { profiles: { balanced: { status: "active" } } } },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      expect(savedProfile("balanced").status).toBe("active");
    });

    test("PATCH { status: null } clears a disabled default back to active-by-absence", async () => {
      defaultRawConfig.llm.profiles.balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const result = await patchRoute.handler({
        body: { llm: { profiles: { balanced: { status: null } } } },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      expect(savedProfile("balanced").status ?? null).toBeNull();
    });

    test("PUT { status: 'active' } re-enables a disabled cloud profile", async () => {
      defaultRawConfig.llm.profiles.balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const result = await replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { status: "active" },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      expect(savedProfile("balanced").status).toBe("active");
    });

    test("SET llm.profiles.balanced.status = 'active' re-enables a disabled cloud profile", async () => {
      defaultRawConfig.llm.profiles.balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const result = await setRoute.handler({
        body: { path: "llm.profiles.balanced.status", value: "active" },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      expect(savedProfile("balanced").status).toBe("active");
    });

    test("SET llm passes when the value carries the invariant profiles unchanged (incl. frozen topP override)", async () => {
      defaultRawConfig.llm.profiles.balanced.topP = 0.7;
      seedGuardConfig(defaultRawConfig);
      const nextLlm = jsonObjectSchema.parse(
        structuredClone(defaultRawConfig.llm),
      );
      nextLlm.activeProfile = "my-custom";
      const result = await setRoute.handler({
        body: { path: "llm", value: nextLlm },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      // The pre-existing topP override survives untouched.
      expect(savedProfile("balanced").topP).toBe(0.7);
      expect(savedLlm().activeProfile).toBe("my-custom");
    });

    test("PATCH deleting a user-sourced balanced entry is allowed (invariance is source-gated)", async () => {
      // A `source: "user"` entry passes the cloud-deletion guard AND the
      // invariant guard — both key on the on-disk entry's managed source, so
      // a user-owned profile sharing a cloud name stays deletable.
      defaultRawConfig.llm.profiles.balanced.source = "user";
      seedGuardConfig(defaultRawConfig);
      const result = await patchRoute.handler({
        body: { llm: { profiles: { balanced: null } } },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
    });

    test("PUT full edits on a user-sourced balanced entry are allowed (invariance is source-gated)", async () => {
      defaultRawConfig.llm.profiles["balanced"] = {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      };
      seedGuardConfig(defaultRawConfig);
      const result = await replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { provider: "openai", model: "gpt-4o", topP: 0.5 },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      const profile = savedProfile("balanced");
      expect(profile.provider).toBe("openai");
      expect(profile.model).toBe("gpt-4o");
      expect(profile.topP).toBe(0.5);
    });

    test("PUT full edits on a custom profile remain allowed", async () => {
      const result = await replaceRoute.handler({
        pathParams: { name: "my-custom" },
        body: { provider: "openai", model: "gpt-4o", maxTokens: 4096 },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      const profile = savedProfile("my-custom");
      expect(profile.provider).toBe("openai");
      expect(profile.model).toBe("gpt-4o");
      expect(profile.maxTokens).toBe(4096);
    });

    test("PATCH non-profile llm writes are unaffected", async () => {
      const result = await patchRoute.handler({
        body: { llm: { activeProfile: "balanced" } },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      expect(savedLlm().activeProfile).toBe("balanced");
      // The invariant profiles are untouched by an unrelated llm write.
      expect(savedProfile("balanced")).toEqual(
        makeDefaultRawConfig().llm.profiles.balanced,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Wire-only profile keys (`invariant`, `supportsVision`) are stamped onto
  // config GET/PATCH responses but never persisted. Writes carrying them —
  // e.g. a `config get` → `config set` round-trip — must succeed with the
  // wire keys stripped, not 400 on phantom fields.
  // ---------------------------------------------------------------------------

  describe("wire-only profile keys are stripped from writes", () => {
    test("PATCH re-enable carrying wire keys succeeds and persists neither key", async () => {
      defaultRawConfig.llm.profiles.balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const result = await patchRoute.handler({
        body: {
          llm: {
            profiles: {
              balanced: {
                status: "active",
                invariant: true,
                supportsVision: true,
              },
            },
          },
        },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      const profile = savedProfile("balanced");
      expect(profile.status).toBe("active");
      expect("invariant" in profile).toBe(false);
      expect("supportsVision" in profile).toBe(false);
    });

    test("SET llm.profiles.balanced with a wire-shaped entry (GET round-trip) succeeds", async () => {
      const entry = jsonObjectSchema.parse(
        structuredClone(defaultRawConfig.llm.profiles.balanced),
      );
      entry.invariant = true;
      entry.supportsVision = true;
      const result = await setRoute.handler({
        body: { path: "llm.profiles.balanced", value: entry },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      const profile = savedProfile("balanced");
      expect("invariant" in profile).toBe(false);
      expect("supportsVision" in profile).toBe(false);
      expect(profile.provider).toBe("cadet");
      expect(profile.model).toBe("claude-sonnet-4-6");
    });

    test("SET of a wire-only leaf path never persists the key", async () => {
      const result = await setRoute.handler({
        body: { path: "llm.profiles.balanced.supportsVision", value: true },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      expect("supportsVision" in savedProfile("balanced")).toBe(false);
    });

    // -------------------------------------------------------------------------
    // Stale wire-only keys on disk: configs written before the write-side strip
    // existed can carry `supportsVision` under a cloud profile. The invariant
    // guard ignores wire-only keys on both sides, so a GET → write round-trip
    // (whose incoming copy is stripped) is not rejected for "removing" the
    // stale key — and a full-entry SET drops it from disk.
    // -------------------------------------------------------------------------

    test("SET round-trip re-enabling a cloud profile with stale on-disk supportsVision succeeds and drops the stale key", async () => {
      const balanced = defaultRawConfig.llm.profiles.balanced;
      balanced.supportsVision = true; // stale pre-strip persistence
      balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const entry = jsonObjectSchema.parse(structuredClone(balanced));
      entry.invariant = true; // wire stamp from GET
      entry.status = "active"; // legal re-enable
      const result = await setRoute.handler({
        body: { path: "llm.profiles.balanced", value: entry },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      const profile = savedProfile("balanced");
      expect(profile.status).toBe("active");
      expect("supportsVision" in profile).toBe(false);
      expect("invariant" in profile).toBe(false);
      expect(profile.provider).toBe("cadet");
      expect(profile.model).toBe("claude-sonnet-4-6");
    });

    test("pure no-op SET round-trip with stale on-disk supportsVision succeeds", async () => {
      const balanced = defaultRawConfig.llm.profiles.balanced;
      balanced.supportsVision = true; // stale pre-strip persistence
      seedGuardConfig(defaultRawConfig);
      const entry = jsonObjectSchema.parse(structuredClone(balanced));
      entry.invariant = true; // wire stamp from GET
      const result = await setRoute.handler({
        body: { path: "llm.profiles.balanced", value: entry },
      });
      expect(result).toEqual({ ok: true });
      expectOneCommitCycle();
      const profile = savedProfile("balanced");
      expect("supportsVision" in profile).toBe(false);
      expect("invariant" in profile).toBe(false);
      expect(profile.provider).toBe("cadet");
      expect(profile.model).toBe("claude-sonnet-4-6");
    });

    test("PATCH re-enable carrying wire keys succeeds when the on-disk entry has stale supportsVision", async () => {
      const balanced = defaultRawConfig.llm.profiles.balanced;
      balanced.supportsVision = true; // stale pre-strip persistence
      balanced.status = "disabled";
      seedGuardConfig(defaultRawConfig);
      const result = await patchRoute.handler({
        body: {
          llm: {
            profiles: {
              balanced: {
                status: "active",
                invariant: true,
                supportsVision: true,
              },
            },
          },
        },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      const profile = savedProfile("balanced");
      expect(profile.status).toBe("active");
      // The deep merge starts from the on-disk entry, so the stale key survives
      // a PATCH (only a full-entry SET removes it) — but the write gains no
      // `invariant` key and never 400s on the phantom-field diff.
      expect("invariant" in profile).toBe(false);
    });

    test("PATCH with supportsVision on a custom profile does not persist it", async () => {
      const result = await patchRoute.handler({
        body: {
          llm: {
            profiles: {
              "my-custom": { supportsVision: false, maxTokens: 2048 },
            },
          },
        },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      const profile = savedProfile("my-custom");
      expect("supportsVision" in profile).toBe(false);
      expect(profile.maxTokens).toBe(2048);
    });
  });

  // ---------------------------------------------------------------------------
  // Code-owned default profiles: wire round-trip and shadowing guards
  // ---------------------------------------------------------------------------

  const rawProfilesResponseSchema = z.object({
    llm: z.looseObject({ profiles: z.record(z.string(), jsonObjectSchema) }),
  });

  const getRoute = ROUTES.find((r) => r.operationId === "config_get")!;

  describe("code-owned default profiles — wire view and write normalization", () => {
    test("GET serves thin stubs verbatim — materialization lives on the profiles API", async () => {
      seedGuardConfig({
        llm: {
          profiles: { balanced: { status: "disabled" } },
        },
      });
      const response = rawProfilesResponseSchema.parse(
        await getRoute.handler({}),
      );
      const wireBalanced = response.llm.profiles.balanced;
      expect(wireBalanced).toEqual({ status: "disabled" });
      // Catalog-only defaults (no on-disk stub) do not appear at all — the
      // profiles API's list serves their resolved bodies.
      expect(response.llm.profiles["quality-optimized"]).toBeUndefined();
    });

    test("PUT status re-enable on an absent always-available default creates a thin managed stub", async () => {
      seedGuardConfig({ llm: { profiles: {} } });
      const result = await replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { status: "active" },
      });
      expect(result).toEqual({ ok: true });
      expect(savedProfile("balanced")).toEqual({
        status: "active",
      });
    });

    test("an existing user-source shadow of a default name stays editable", async () => {
      seedGuardConfig({
        llm: {
          profiles: {
            balanced: { source: "user", provider: "openai", model: "gpt-4o" },
          },
        },
      });
      const result = await patchRoute.handler({
        body: { llm: { profiles: { balanced: { model: "gpt-5.4" } } } },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      expect(savedProfile("balanced").model).toBe("gpt-5.4");
    });
  });

  describe("code-owned default profiles — BYO default provider wire view", () => {
    // With the llm.default blob set, the wire view must show the column of the
    // intent × provider matrix that actually dispatches — not the cadet
    // column — and the write path must echo-strip against that same view or an
    // honest GET → write round-trip is rejected.
    test("GET serves no catalog-only defaults — the profiles API materializes the column", async () => {
      seedGuardConfig({
        llm: { default: { provider: "anthropic" }, profiles: {} },
      });
      const response = rawProfilesResponseSchema.parse(
        await getRoute.handler({}),
      );
      expect(response.llm.profiles).toEqual({});
    });

    test("GET → PATCH round-trip of the raw profiles is accepted on a BYO install too", async () => {
      seedGuardConfig({
        llm: {
          default: { provider: "anthropic" },
          profiles: { balanced: { status: "disabled" } },
        },
      });
      const response = rawProfilesResponseSchema.parse(
        await getRoute.handler({}),
      );
      const result = await patchRoute.handler({
        body: { llm: { profiles: response.llm.profiles } },
      });
      expect(result).toHaveProperty("llm");
      expectOneCommitCycle();
      expect(savedProfile("balanced")).toEqual({
        status: "disabled",
      });
      // No absent-default echoes exist to reduce — nothing else is written.
      expect(savedProfiles()["quality-optimized"]).toBeUndefined();
    });

    test("GET → SET llm round-trip of the raw view is accepted and writes no stubs", async () => {
      seedGuardConfig({
        llm: { default: { provider: "anthropic" }, profiles: {} },
      });
      const response = rawProfilesResponseSchema.parse(
        await getRoute.handler({}),
      );
      const result = await setRoute.handler({
        body: { path: "llm", value: response.llm },
      });
      expect(result).toHaveProperty("ok");
      // The raw response carries no materialized catalog bodies, so the
      // catalog-only default stays catalog-only.
      expect(savedProfiles().balanced).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // PATCH /v1/config — legacy service-mode scrub
  // ---------------------------------------------------------------------------

  describe("PATCH /v1/config — provider-only services scrub legacy mode", () => {
    test("a paired provider+mode write persists without the mode key", async () => {
      // Web clients pair provider writes with `mode` so their saves stay valid
      // on daemons whose schemas still carry it; the raw config must not
      // resurrect the removed field on every save.
      await patchRoute.handler({
        body: {
          services: {
            "image-generation": { provider: "cadet", mode: "managed" },
            "web-search": { provider: "brave", mode: "managed" },
          },
        },
      });

      const services = z
        .record(z.string(), jsonObjectSchema)
        .parse(jsonObjectSchema.parse(committedRaw()).services);
      // The section schemas are closed: the parse strips the legacy `mode`
      // key and materializes the section's defaults around the user's values.
      expect("mode" in services["image-generation"]!).toBe(false);
      expect(services["image-generation"]!.provider).toBe("cadet");
      expect("mode" in services["web-search"]!).toBe(false);
      expect(services["web-search"]!.provider).toBe("brave");
    });
  });
});
