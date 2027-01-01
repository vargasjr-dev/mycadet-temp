import type { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { asConversation } from "../../../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import { AgentLoop } from "../../../agent/loop.js";
import { AssistantConfigSchema } from "../../../config/schema.js";
import type { Conversation } from "../../../daemon/conversation.js";
import type { TrustContext } from "../../../daemon/trust-context-types.js";
import {
  addMessage,
  createConversation,
  forkConversationForRetrospective,
  getConversation,
  getMessages,
} from "../../../persistence/conversation-crud.js";
import {
  getDb,
  getMemoryDb,
  getMemorySqlite,
  resetDb,
} from "../../../persistence/db-connection.js";
import { initializeDb } from "../../../persistence/db-init.js";
import type { MemoryJob } from "../../../persistence/jobs-store.js";
import {
  conversations,
  messages,
} from "../../../persistence/schema/conversations.js";
import {
  memoryJobs,
  memoryRetrospectiveState,
} from "../../../persistence/schema/memory-core.js";
import type {
  Message,
  Provider,
  ProviderResponse,
  SendMessageOptions,
} from "../../../providers/types.js";
import * as realAgentWakeModule from "../../../runtime/agent-wake.js";
import { ToolDefinition } from "../../../tools/tool-types.js";
import { ProviderError } from "../../../util/errors.js";
import { ContextWindowManager } from "../compaction/window-manager.js";
import {
  MEMORY_RETROSPECTIVE_FORK_SOURCE,
  MEMORY_RETROSPECTIVE_GROUP_ID,
} from "./memory-retrospective-constants.js";
import {
  memoryRetrospectiveJob,
  runForkBasedRetrospective,
} from "./memory-retrospective-job.js";

// Disable memory so persistence writes don't index into the real memory
// pipeline (both flags default true under the real loader).
setConfig("memory", { enabled: false, v2: { enabled: false } });

import {
  _resetRetrospectiveCursorColumnForTests,
  appendToRememberedLog,
  bumpRetrospectiveLastRunAt,
  ensureRetrospectiveCursorColumn,
  forkRetrospectiveState,
  getRetrospectiveState,
  listRetrospectiveStates,
  REMEMBERED_LOG_MAX_BYTES,
  REMEMBERED_LOG_MAX_ENTRIES,
  upsertRetrospectiveState,
} from "./memory-retrospective-state.js";

await initializeDb();

// `memory_retrospective_state` now lives on the dedicated memory connection and
// no longer carries a foreign key to `conversations`, so tests seed plain
// conversation ids without a backing conversation row.
function withTemporaryMemorySchema(run: (db: Database) => void): void {
  const db = getMemorySqlite()!;
  db.exec("BEGIN");
  try {
    run(db);
  } finally {
    db.exec("ROLLBACK");
  }
}

function resetTables(): void {
  getMemorySqlite()!.exec("DELETE FROM memory_retrospective_state");
}

describe("appendToRememberedLog", () => {
  test("appends new entries after existing ones, order preserved", () => {
    expect(appendToRememberedLog(["a", "b"], ["c"])).toEqual(["a", "b", "c"]);
    expect(appendToRememberedLog([], ["x"])).toEqual(["x"]);
    expect(appendToRememberedLog(["x"], [])).toEqual(["x"]);
  });

  test("entry cap keeps the most recent entries", () => {
    const existing = Array.from({ length: 99 }, (_, i) => `old-${i}`);
    const result = appendToRememberedLog(existing, ["new-1", "new-2", "new-3"]);

    expect(result).toHaveLength(REMEMBERED_LOG_MAX_ENTRIES);
    // Oldest entries dropped first.
    expect(result[0]).toBe("old-2");
    expect(result.at(-1)).toBe("new-3");
  });

  test("byte cap binds before the entry cap when entries are large", () => {
    // 20 entries of ~1 KB each — well under the entry cap but over 8 KB.
    const entries = Array.from(
      { length: 20 },
      (_, i) => `${i}-${"x".repeat(1024)}`,
    );
    const result = appendToRememberedLog([], entries);

    expect(result.length).toBeLessThan(entries.length);
    expect(result.length).toBeGreaterThan(0);
    expect(
      Buffer.byteLength(JSON.stringify(result), "utf8"),
    ).toBeLessThanOrEqual(REMEMBERED_LOG_MAX_BYTES);
    // Most recent entries survive.
    expect(result.at(-1)).toBe(entries.at(-1));
  });

  test("a single entry larger than the byte cap yields an empty log", () => {
    const huge = "y".repeat(REMEMBERED_LOG_MAX_BYTES + 1);
    expect(appendToRememberedLog([], [huge])).toEqual([]);
  });
});

describe("memory-retrospective-state remembered log persistence", () => {
  beforeEach(() => {
    resetTables();
  });

  test("upsert persists the log and getRetrospectiveState parses it back", () => {
    upsertRetrospectiveState({
      conversationId: "conv-log",
      lastProcessedMessageId: "m1",
      lastRunAt: 1000,
      rememberedLog: ["save one", "save two"],
    });

    const state = getRetrospectiveState("conv-log");
    expect(state?.rememberedLog).toEqual(["save one", "save two"]);
    expect(state?.lastProcessedMessageId).toBe("m1");
  });

  test("upsert without rememberedLog preserves the stored log", () => {
    upsertRetrospectiveState({
      conversationId: "conv-preserve",
      lastProcessedMessageId: "m1",
      lastRunAt: 1000,
      rememberedLog: ["keep me"],
    });
    upsertRetrospectiveState({
      conversationId: "conv-preserve",
      lastProcessedMessageId: "m2",
      lastRunAt: 2000,
    });

    const state = getRetrospectiveState("conv-preserve");
    expect(state?.lastProcessedMessageId).toBe("m2");
    expect(state?.rememberedLog).toEqual(["keep me"]);
  });

  test("missing/NULL column value parses as an empty log", () => {
    upsertRetrospectiveState({
      conversationId: "conv-null-log",
      lastProcessedMessageId: "m1",
      lastRunAt: 1000,
    });

    expect(getRetrospectiveState("conv-null-log")?.rememberedLog).toEqual([]);
  });

  test("malformed stored JSON degrades to an empty log instead of throwing", () => {
    upsertRetrospectiveState({
      conversationId: "conv-corrupt",
      lastProcessedMessageId: "m1",
      lastRunAt: 1000,
      rememberedLog: ["x"],
    });
    getMemorySqlite()!
      .query(
        "UPDATE memory_retrospective_state SET remembered_log = ? WHERE conversation_id = ?",
      )
      .run("not-json{{", "conv-corrupt");

    expect(getRetrospectiveState("conv-corrupt")?.rememberedLog).toEqual([]);
  });

  test("bumpRetrospectiveLastRunAt seeds the empty-string sentinel with an empty log and preserves an existing log", async () => {
    // Failure-only row: "" sentinel, empty log.
    await bumpRetrospectiveLastRunAt("conv-failure-only", 1000);
    const freshState = getRetrospectiveState("conv-failure-only");
    expect(freshState?.lastProcessedMessageId).toBe("");
    expect(freshState?.rememberedLog).toEqual([]);

    // Existing row with a log: a failure bump must not clobber it.
    upsertRetrospectiveState({
      conversationId: "conv-seasoned",
      lastProcessedMessageId: "m1",
      lastRunAt: 1000,
      rememberedLog: ["survives failures"],
    });
    await bumpRetrospectiveLastRunAt("conv-seasoned", 2000);
    const seasonedState = getRetrospectiveState("conv-seasoned");
    expect(seasonedState?.lastRunAt).toBe(2000);
    expect(seasonedState?.rememberedLog).toEqual(["survives failures"]);
  });

  test("forkRetrospectiveState copies the log verbatim to the forked child", () => {
    upsertRetrospectiveState({
      conversationId: "conv-fork-source",
      lastProcessedMessageId: "",
      lastRunAt: 1000,
      rememberedLog: ["parent baseline"],
    });

    forkRetrospectiveState({
      // The main-DB handle is unused now; the write lands on the memory
      // connection.
      database: getDb(),
      sourceConversationId: "conv-fork-source",
      forkedConversationId: "conv-fork-child",
      forkedMessageIds: new Map(),
      lastCopiedSourceMessageId: null,
    });

    expect(getRetrospectiveState("conv-fork-child")?.rememberedLog).toEqual([
      "parent baseline",
    ]);
  });
});

const realWake = realAgentWakeModule.wakeAgentForOpportunity;

// ── Scripted provider ────────────────────────────────────────────────
//
// Each entry is either a canned response or a thrown rejection, consumed in
// order; the last entry repeats. Reassigned per test.
type ProviderStep = { response: ProviderResponse } | { reject: Error };
let providerScript: ProviderStep[] = [];
let providerCallCount = 0;

const scriptedProvider: Provider = {
  name: "mock-provider",
  async sendMessage(
    _messages: Message[],
    _options?: SendMessageOptions,
  ): Promise<ProviderResponse> {
    const step =
      providerScript[providerCallCount] ??
      providerScript[providerScript.length - 1];
    providerCallCount++;
    if (!step) {
      throw new Error("provider script exhausted");
    }
    if ("reject" in step) {
      throw step.reject;
    }
    return step.response;
  },
};

function textResponse(text: string): ProviderResponse {
  return {
    content: [{ type: "text", text }],
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "end_turn",
  };
}

function rememberToolUseResponse(fact: string): ProviderResponse {
  return {
    content: [
      {
        type: "tool_use",
        id: "tu-1",
        name: "remember",
        input: { content: fact },
      },
    ],
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "tool_use",
  };
}

const rememberToolDef: ToolDefinition[] = [
  {
    name: "remember",
    description: "Save a fact to memory",
    input_schema: {
      type: "object",
      properties: { content: { type: "string" } },
    },
  },
];

// ── Conversation double wrapping a REAL AgentLoop ────────────────────
//
// Structural double for the fork conversation the wake resolves: only the
// members the wake touches, with `agentLoop` a real `AgentLoop` over the
// scripted provider so provider failures exercise the loop's genuine
// catch/stopTurn path. Tail persistence, state reads/writes, and fork
// cleanup all run against the real test DB.
function makeForkConversationDouble(forkId: string): Conversation {
  const rows = getMessages(forkId);
  const messages: Message[] = rows.map((row) => {
    if (row.role !== "user" && row.role !== "assistant") {
      throw new Error(`Unexpected fixture role: ${row.role}`);
    }
    return { role: row.role, content: row.content };
  });

  const agentLoop = new AgentLoop({
    provider: scriptedProvider,
    systemPrompt: "chain-test system prompt",
    conversationId: forkId,
    tools: rememberToolDef,
    toolExecutor: async () => ({ content: "Saved.", isError: false }),
  });

  let processing = false;
  let activeAllowedTools: Set<string> | undefined;
  let persistentTrust: TrustContext | undefined;
  let turnTrust: TrustContext | undefined;

  const conversation = {
    conversationId: forkId,
    agentLoop,
    provider: scriptedProvider,
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    messages,
    // The wake trims its own run input; nothing here is tagged as a camera
    // frame, so the real pass would return the array unchanged too.
    trimAgedSightFrames: (msgs: Message[]) => msgs,
    getMessages: () => messages,
    isProcessing: () => processing,
    setProcessing: (on: boolean) => {
      processing = on;
    },
    waitForIdle: async () => true,
    get subagentAllowedTools() {
      return activeAllowedTools;
    },
    setSubagentAllowedTools: (tools: Set<string> | undefined) => {
      activeAllowedTools = tools;
    },
    preactivatedSkillIds: undefined,
    setPreactivatedSkillIds: () => {},
    subagentToolGateMode: undefined,
    toolContextPin: undefined,
    currentTurnRequestOrigin: undefined,
    wakePersonaOverride: undefined,
    currentCallSite: undefined,
    currentTurnOverrideProfile: undefined,
    hasNoClient: false,
    get currentTurnTrustContext(): TrustContext | undefined {
      return turnTrust;
    },
    set currentTurnTrustContext(value: TrustContext | undefined) {
      turnTrust = value;
    },
    get trustContext(): TrustContext | undefined {
      return persistentTrust;
    },
    setTrustContext: (ctx: TrustContext) => {
      persistentTrust = ctx;
    },
    maybeCompact: async () => null,
    // The wake rebuilds the loop prompt under its per-turn stamps.
    syncLoopSystemPrompt: () => {},
    contextWindowManager: Object.assign(
      Object.create(ContextWindowManager.prototype),
      { estimateInputTokens: () => 1_000 },
    ),
    getTurnChannelContext: () => null,
    getTurnInterfaceContext: () => null,
    buildCurrentSystemPrompt: () => "chain-test system prompt",
    modelOverride: undefined,
    drainQueue: async () => {},
  };
  return asConversation(conversation);
}

const chainConfig = AssistantConfigSchema.parse({
  memory: {
    v2: { enabled: true },
    retrospective: {
      enabled: true,
      keepSupersededRuns: false,
      matchConversationProfile: false,
      promptPath: null,
      requireUserActivity: false,
      sweepIntervalMs: 8 * 60 * 60 * 1000,
      sweepLookbackMs: 7 * 24 * 60 * 60 * 1000,
    },
  },
  ui: {},
});

const PRIOR_FACT = "User's cat is named Mochi";

interface ChainFixture {
  sourceId: string;
  priorRetroId: string;
  seededCursorId: string;
  newMessageId: string;
}

/**
 * Stage the full pre-run world in the real DB: a source conversation with
 * processed history, a genuine prior retrospective fork, a seeded state row
 * (cursor + remembered log), and one new unprocessed user message.
 */
async function stageChainFixture(): Promise<ChainFixture> {
  const source = await createConversation("Chain source");
  const first = await addMessage(
    source.id,
    "user",
    JSON.stringify([{ type: "text", text: "Hi, my cat is named Mochi." }]),
  );
  await addMessage(
    source.id,
    "assistant",
    JSON.stringify([{ type: "text", text: "Noted!" }]),
  );

  const prior = await forkConversationForRetrospective({
    conversationId: source.id,
    throughMessageId: first.id,
    source: MEMORY_RETROSPECTIVE_FORK_SOURCE,
    title: "Chain source (Retrospective)",
    conversationType: "background",
    groupId: MEMORY_RETROSPECTIVE_GROUP_ID,
  });

  const processedThrough = await addMessage(
    source.id,
    "assistant",
    JSON.stringify([{ type: "text", text: "Anything else?" }]),
  );
  await upsertRetrospectiveState({
    conversationId: source.id,
    lastProcessedMessageId: processedThrough.id,
    lastRunAt: Date.now() - 60 * 60 * 1000,
    rememberedLog: [PRIOR_FACT],
  });

  const fresh = await addMessage(
    source.id,
    "user",
    JSON.stringify([{ type: "text", text: "I just moved to Lisbon." }]),
  );

  return {
    sourceId: source.id,
    priorRetroId: prior.id,
    seededCursorId: processedThrough.id,
    newMessageId: fresh.id,
  };
}

/** Fork conversations currently rooted at the given source. */
function listRetroForksOf(sourceId: string): string[] {
  const db = getDb();
  return db
    .select({ id: conversations.id })
    .from(conversations)
    .all()
    .map((row) => row.id)
    .filter((id) => {
      const conv = getConversation(id);
      return (
        conv?.source === MEMORY_RETROSPECTIVE_FORK_SOURCE &&
        conv.forkParentConversationId === sourceId
      );
    });
}

function resetChainTables(): void {
  const db = getDb();
  getMemoryDb()!.delete(memoryRetrospectiveState).run();
  getMemoryDb()!.delete(memoryJobs).run();
  db.delete(messages).run();
  db.delete(conversations).run();
}

function makeJob(conversationId: string): MemoryJob<{
  conversationId?: string;
}> {
  return {
    id: "job-1",
    type: "memory_retrospective",
    payload: { conversationId },
    status: "pending",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

// Use the real wake and AgentLoop with a scripted provider and persisted fork.
describe("memory retrospective wake state chain (real AgentLoop)", () => {
  beforeEach(() => {
    resetChainTables();
    providerScript = [];
    providerCallCount = 0;
    spyOn(realAgentWakeModule, "wakeAgentForOpportunity").mockImplementation(
      (opts) =>
        realWake(opts, {
          resolveTarget: async (wakeOpts) =>
            makeForkConversationDouble(wakeOpts.conversationId),
        }),
    );
  });
  afterEach(() => mock.restore());

  async function stageFirstReview() {
    const source = await createConversation("First review");
    const last = await addMessage(
      source.id,
      "user",
      JSON.stringify([{ type: "text", text: "My cat is Mochi." }]),
    );
    return { sourceId: source.id, lastId: last.id };
  }
  test("a provider rejection on the first job starts cooldown without consuming the window", async () => {
    const { sourceId } = await stageFirstReview();
    providerScript = [
      {
        reject: new ProviderError(
          "This model does not support image input.",
          "openai",
          400,
        ),
      },
    ];
    const result = await memoryRetrospectiveJob(makeJob(sourceId), chainConfig);
    expect(providerCallCount).toBeGreaterThan(0);
    expect(result).toMatchObject({ kind: "wake_failed", reason: "run_error" });
    const state = getRetrospectiveState(sourceId);
    expect(state?.lastRunAt).toBeGreaterThan(0);
    expect(state?.lastProcessedMessageId).toBe("");
    expect(listRetroForksOf(sourceId)).toEqual([]);
  });
  test("a durable remember through the job advances the first cursor", async () => {
    const { sourceId, lastId } = await stageFirstReview();
    providerScript = [
      { response: rememberToolUseResponse("provider-path fact") },
      { response: textResponse("Done.") },
    ];
    const result = await memoryRetrospectiveJob(makeJob(sourceId), chainConfig);
    expect(providerCallCount).toBeGreaterThan(0);
    expect(result.kind).toBe("invoked");
    expect(getRetrospectiveState(sourceId)).toMatchObject({
      lastProcessedMessageId: lastId,
      rememberedLog: ["provider-path fact"],
    });
    const forks = listRetroForksOf(sourceId);
    expect(forks).toHaveLength(1);
    const roles = getMessages(forks[0]!).map((row) => row.role);
    expect(roles[0]).toBe("user");
    expect(roles).toContain("assistant");
  });
  test("a text-only job advances the first cursor without adding findings", async () => {
    const { sourceId, lastId } = await stageFirstReview();
    providerScript = [{ response: textResponse("Nothing worth saving.") }];
    const result = await memoryRetrospectiveJob(makeJob(sourceId), chainConfig);
    expect(providerCallCount).toBeGreaterThan(0);
    expect(result).toMatchObject({ kind: "invoked", noFindings: true });
    expect(getRetrospectiveState(sourceId)).toMatchObject({
      lastProcessedMessageId: lastId,
      rememberedLog: [],
    });
  });
  test("provider rejection: no cursor advance, no log mutation, prior kept, fork cleaned up, window retryable", async () => {
    const fixture = await stageChainFixture();
    const stateBefore = getRetrospectiveState(fixture.sourceId);

    // The real loop swallows this into agent_loop_exit("error"); nothing is
    // scripted at the event level.
    providerScript = [
      { reject: new Error("400 this model does not support image input") },
    ];

    const outcome = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );

    expect(outcome.kind).toBe("wake_failed");
    if (outcome.kind === "wake_failed") {
      expect(outcome.reason).toBe("run_error");
    }

    // (1) No successful finalization: cursor and remembered log unchanged.
    const stateAfter = getRetrospectiveState(fixture.sourceId);
    expect(stateAfter?.lastProcessedMessageId).toBe(fixture.seededCursorId);
    expect(stateAfter?.rememberedLog).toEqual([PRIOR_FACT]);
    // Cooldown applies to the failed attempt.
    expect(stateAfter!.lastRunAt).toBeGreaterThan(stateBefore!.lastRunAt!);

    // Prior retrospective (the dedup-baseline fallback) survives.
    expect(getConversation(fixture.priorRetroId)).not.toBeNull();
    // This run's own orphan fork is deleted; the prior is the only fork left.
    expect(listRetroForksOf(fixture.sourceId)).toEqual([fixture.priorRetroId]);

    // (2) The window stays retryable: the same slice succeeds on retry.
    // The finalizer accepts a text-only reply as a completed empty-handed
    // review; a verified remember write is the other accepted evidence.
    providerScript = [{ response: textResponse("Nothing new to save.") }];
    providerCallCount = 0;
    const retry = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );
    expect(retry.kind).toBe("invoked");
    const stateRetried = getRetrospectiveState(fixture.sourceId);
    expect(stateRetried?.lastProcessedMessageId).toBe(fixture.newMessageId);
  });

  test("clean empty reply (HTTP-200, content: []): fails closed, state preserved, window retryable", async () => {
    const fixture = await stageChainFixture();

    // A well-formed provider success whose finalized output is unusable:
    // empty content array, clean end_turn. The real loop exits
    // no_tool_calls; the retrospective's requireUsableOutput turns that
    // into a failed, retryable pass instead of consuming the window.
    providerScript = [
      {
        response: {
          content: [],
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 0 },
          stopReason: "end_turn",
        },
      },
    ];

    const outcome = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );

    expect(outcome.kind).toBe("wake_failed");
    if (outcome.kind === "wake_failed") {
      expect(outcome.reason).toBe("no_output");
    }

    // No finalization: cursor, log, and the prior retrospective untouched;
    // the orphan fork is cleaned up.
    const state = getRetrospectiveState(fixture.sourceId);
    expect(state?.lastProcessedMessageId).toBe(fixture.seededCursorId);
    expect(state?.rememberedLog).toEqual([PRIOR_FACT]);
    expect(getConversation(fixture.priorRetroId)).not.toBeNull();
    expect(listRetroForksOf(fixture.sourceId)).toEqual([fixture.priorRetroId]);

    // The window stays retryable and a usable reply consumes it.
    providerScript = [{ response: textResponse("Nothing new to save.") }];
    providerCallCount = 0;
    const retry = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );
    expect(retry.kind).toBe("invoked");
    expect(
      getRetrospectiveState(fixture.sourceId)?.lastProcessedMessageId,
    ).toBe(fixture.newMessageId);
  });

  test("a paraphrased empty-handed conclusion consumes the window", async () => {
    const fixture = await stageChainFixture();

    // The instruction asks a pass with nothing to save to say so; it does not
    // dictate the sentence. The real loop ends this run on `no_tool_calls`,
    // which is what proves the model reached its own conclusion.
    providerScript = [
      { response: textResponse("Nothing further to save, all covered above.") },
    ];

    const outcome = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );

    expect(outcome.kind).toBe("invoked");
    if (outcome.kind === "invoked") {
      expect(outcome.noFindings).toBe(true);
    }
    const state = getRetrospectiveState(fixture.sourceId);
    expect(state?.lastProcessedMessageId).toBe(fixture.newMessageId);
    // A pass that saved nothing adds nothing to the dedup baseline.
    expect(state?.rememberedLog).toEqual([PRIOR_FACT]);
  });

  test("usable-output control: cursor advances, remembered log grows, prior retrospective is GC'd", async () => {
    const fixture = await stageChainFixture();

    providerScript = [
      { response: rememberToolUseResponse("User moved to Lisbon") },
      { response: textResponse("Saved the move to memory.") },
    ];

    const outcome = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );

    expect(outcome.kind).toBe("invoked");
    if (outcome.kind === "invoked") {
      expect(outcome.cutoffMessageId).toBe(fixture.newMessageId);
      expect(outcome.noFindings).toBe(false);
    }

    // (3) Real finalization against real rows: cursor advanced, this run's
    // remember (extracted from the fork's persisted tail) appended to the
    // cumulative log, superseded prior GC'd.
    const state = getRetrospectiveState(fixture.sourceId);
    expect(state?.lastProcessedMessageId).toBe(fixture.newMessageId);
    expect(state?.rememberedLog).toEqual([PRIOR_FACT, "User moved to Lisbon"]);
    expect(getConversation(fixture.priorRetroId)).toBeNull();
  });

  test("rejection after a live checkpoint stays invoked: landed side effects are honored", async () => {
    const fixture = await stageChainFixture();

    // First call: a full remember tool round (checkpoint goes live and the
    // tail is persisted). Second call: provider rejection, swallowed by the
    // real loop into a no-output stop.
    providerScript = [
      { response: rememberToolUseResponse("User moved to Lisbon") },
      { reject: new Error("500 provider died mid-run") },
    ];

    const outcome = await runForkBasedRetrospective(
      fixture.sourceId,
      chainConfig,
    );

    // (4) The run's `remember` executed, so it must not read as skipped:
    // the wake reports invoked and finalization honors the landed work.
    expect(outcome.kind).toBe("invoked");
    const state = getRetrospectiveState(fixture.sourceId);
    expect(state?.lastProcessedMessageId).toBe(fixture.newMessageId);
    expect(state?.rememberedLog).toEqual([PRIOR_FACT, "User moved to Lisbon"]);
  });
});

describe("memory-retrospective-state cursor timestamp", () => {
  beforeEach(() => {
    resetTables();
  });

  test("upsert persists lastProcessedCreatedAt and both reads return it", async () => {
    await upsertRetrospectiveState({
      conversationId: "conv-ts",
      lastProcessedMessageId: "m1",
      lastProcessedCreatedAt: 1_234,
      lastRunAt: 1000,
    });

    expect(getRetrospectiveState("conv-ts")?.lastProcessedCreatedAt).toBe(
      1_234,
    );
    expect(
      listRetrospectiveStates(10).find((s) => s.conversationId === "conv-ts")
        ?.lastProcessedCreatedAt,
    ).toBe(1_234);
  });

  test("an upsert that omits the timestamp records unknown for the new pointer", async () => {
    await upsertRetrospectiveState({
      conversationId: "conv-ts",
      lastProcessedMessageId: "m1",
      lastProcessedCreatedAt: 1_234,
      lastRunAt: 1000,
    });
    await upsertRetrospectiveState({
      conversationId: "conv-ts",
      lastProcessedMessageId: "m2",
      lastRunAt: 2000,
    });

    const state = getRetrospectiveState("conv-ts");
    expect(state?.lastProcessedMessageId).toBe("m2");
    expect(state?.lastProcessedCreatedAt).toBeNull();
  });

  test("bumpRetrospectiveLastRunAt leaves the timestamp untouched", async () => {
    await upsertRetrospectiveState({
      conversationId: "conv-ts",
      lastProcessedMessageId: "m1",
      lastProcessedCreatedAt: 1_234,
      lastRunAt: 1000,
    });
    await bumpRetrospectiveLastRunAt("conv-ts", 5000);

    const state = getRetrospectiveState("conv-ts");
    expect(state?.lastRunAt).toBe(5000);
    expect(state?.lastProcessedCreatedAt).toBe(1_234);
  });

  test("forking carries the forked pointer's createdAt, read through the main handle", async () => {
    const db = getDb();
    createConversation({ id: "conv-fork-ts-src" });
    createConversation({ id: "conv-fork-ts-dst" });
    for (const [id, conversationId] of [
      ["src-m1", "conv-fork-ts-src"],
      ["dst-m1", "conv-fork-ts-dst"],
    ] as const) {
      db.insert(messages)
        .values({
          id,
          conversationId,
          role: "user",
          content: "[]",
          createdAt: 4_000,
          metadata: null,
        })
        .run();
    }
    await upsertRetrospectiveState({
      conversationId: "conv-fork-ts-src",
      lastProcessedMessageId: "src-m1",
      lastProcessedCreatedAt: 4_000,
      lastRunAt: 1,
    });

    forkRetrospectiveState({
      database: db,
      sourceConversationId: "conv-fork-ts-src",
      forkedConversationId: "conv-fork-ts-dst",
      forkedMessageIds: new Map([["src-m1", "dst-m1"]]),
      lastCopiedSourceMessageId: "src-m1",
    });

    const child = getRetrospectiveState("conv-fork-ts-dst");
    expect(child?.lastProcessedMessageId).toBe("dst-m1");
    expect(child?.lastProcessedCreatedAt).toBe(4_000);

    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("a source cursor whose row was regenerated away is placed by its stored bound, not clamped past the copies", async () => {
    const db = getDb();
    createConversation({ id: "conv-fork-bound-src" });
    createConversation({ id: "conv-fork-bound-dst" });
    // src-m2 (createdAt 2_000) was the cursor; a regenerate deleted it and
    // src-m3 replaced it. The fork copies src-m1 and src-m3.
    for (const [id, conversationId, createdAt] of [
      ["src-m1", "conv-fork-bound-src", 1_000],
      ["src-m3", "conv-fork-bound-src", 3_000],
      ["dst-m1", "conv-fork-bound-dst", 1_000],
      ["dst-m3", "conv-fork-bound-dst", 3_000],
    ] as const) {
      db.insert(messages)
        .values({
          id,
          conversationId,
          role: "user",
          content: "[]",
          createdAt,
          metadata: null,
        })
        .run();
    }
    await upsertRetrospectiveState({
      conversationId: "conv-fork-bound-src",
      lastProcessedMessageId: "src-m2",
      lastProcessedCreatedAt: 2_000,
      lastRunAt: 1,
    });

    forkRetrospectiveState({
      database: db,
      sourceConversationId: "conv-fork-bound-src",
      forkedConversationId: "conv-fork-bound-dst",
      forkedMessageIds: new Map([
        ["src-m1", "dst-m1"],
        ["src-m3", "dst-m3"],
      ]),
      lastCopiedSourceMessageId: "src-m3",
    });

    const child = getRetrospectiveState("conv-fork-bound-dst");
    expect(child?.lastProcessedMessageId).toBe("dst-m1");
    expect(child?.lastProcessedCreatedAt).toBe(1_000);

    // A bound before every copied row leaves the child with nothing processed.
    await upsertRetrospectiveState({
      conversationId: "conv-fork-bound-src",
      lastProcessedMessageId: "src-m0",
      lastProcessedCreatedAt: 500,
      lastRunAt: 1,
    });
    forkRetrospectiveState({
      database: db,
      sourceConversationId: "conv-fork-bound-src",
      forkedConversationId: "conv-fork-bound-dst",
      forkedMessageIds: new Map([
        ["src-m1", "dst-m1"],
        ["src-m3", "dst-m3"],
      ]),
      lastCopiedSourceMessageId: "src-m3",
    });
    expect(
      getRetrospectiveState("conv-fork-bound-dst")?.lastProcessedMessageId,
    ).toBe("");

    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("ensureRetrospectiveCursorColumn adds the column to a legacy table once and is a no-op after", () => {
    withTemporaryMemorySchema((raw) => {
      raw.exec("DROP TABLE memory_retrospective_state");
      raw.exec(`
      CREATE TABLE memory_retrospective_state (
        conversation_id TEXT PRIMARY KEY,
        last_processed_message_id TEXT NOT NULL,
        last_run_at INTEGER NOT NULL,
        remembered_log TEXT
      )
    `);
      _resetRetrospectiveCursorColumnForTests();

      expect(ensureRetrospectiveCursorColumn("test")).toBe(true);
      expect(ensureRetrospectiveCursorColumn("test")).toBe(true);

      const columns = raw
        .query<
          { name: string },
          []
        >("PRAGMA table_info(memory_retrospective_state)")
        .all();
      expect(
        columns.filter((c) => c.name === "last_processed_created_at"),
      ).toHaveLength(1);
    });
  });

  test("a replaced memory connection is probed again, so a restored database without the column gets it", () => {
    expect(ensureRetrospectiveCursorColumn("test")).toBe(true);

    // What a restore or import does: the stored connections are dropped and
    // reopened. Strip the column on the reopened file to stand in for an
    // older database.
    resetDb();
    withTemporaryMemorySchema((reopened) => {
      reopened.exec(
        "ALTER TABLE memory_retrospective_state DROP COLUMN last_processed_created_at",
      );

      expect(getRetrospectiveState("conv-none")).toBeNull();
      expect(ensureRetrospectiveCursorColumn("test")).toBe(true);
      const columns = reopened
        .query<
          { name: string },
          []
        >("PRAGMA table_info(memory_retrospective_state)")
        .all();
      expect(columns.some((c) => c.name === "last_processed_created_at")).toBe(
        true,
      );
    });
  });
});

describe("fail-soft when the underlying statement fails", () => {
  // The memory connection is present, but the relocated table is gone (a
  // corrupt/dropped table, SQLITE_FULL, I/O error, or SQLITE_BUSY after
  // timeout). The fork copy runs inside the main fork transaction, so it must
  // degrade like the null-connection case — log a warning and no-op — rather
  // than throwing out and aborting the user-visible fork.
  test("forkRetrospectiveState no-ops when the target table is missing", () => {
    withTemporaryMemorySchema((raw) => {
      raw.exec("DROP TABLE memory_retrospective_state");

      expect(() =>
        forkRetrospectiveState({
          database: getDb(),
          sourceConversationId: "conv-parent",
          forkedConversationId: "conv-child",
          forkedMessageIds: new Map(),
          lastCopiedSourceMessageId: null,
        }),
      ).not.toThrow();
    });
  });
});
