/**
 * Tests for the v2 routing wired into `ConversationGraphMemory.prepareMemory`.
 *
 * The wiring layer at `conversation-graph-memory.ts` dispatches on
 * `isV2InjectionEngineActive` to decide whether to swap v1's injection step
 * for the v2 activation pipeline — so the v2 engine runs only when memory is
 * on, `memory.v2.enabled` is set, and v3 is not the live injected source.
 *
 * This file uses the *real* `injectMemoryV2Block` and stubs only the
 * lower-level deps (Qdrant client, embedding backend) the way
 * `memory/v2/__tests__/injection.test.ts` does — mocking `injection.js`
 * itself would clobber that sibling test when both files run in the same
 * `bun test` invocation, since `mock.module` is process-global. Avoiding
 * the mock keeps the suite hermetic in either order.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import type { Message } from "@mycadet/plugin-api";

import { AssistantConfig } from "../../../../config/schema.js";

// ---------------------------------------------------------------------------
// Module mocks (must precede the dynamic imports below)
// ---------------------------------------------------------------------------

// Stub the v1 retriever so we don't reach Qdrant. Both modes return zero
// nodes — the v1 injection branch becomes a no-op, isolating the assertion
// to "did the v2 routing fire?". Tracked via `mock()` so tests can also
// assert that v1 retrieval is *not* called when v2 is enabled.
const loadContextMemoryMock = mock(async () => ({
  nodes: [],
  serendipityNodes: [],
  latencyMs: 1,
  metrics: null,
  queryVector: undefined,
  sparseVector: undefined,
  userQueryVector: undefined,
  userQuerySparseVector: undefined,
}));
const retrieveForTurnMock = mock(async () => ({
  nodes: [],
  latencyMs: 1,
  metrics: null,
  queryVector: undefined,
  sparseVector: undefined,
}));
mock.module("../v1/graph/retriever.js", () => ({
  loadContextMemory: loadContextMemoryMock,
  retrieveForTurn: retrieveForTurnMock,
}));

// Programmable embedding + Qdrant state. Mirrors the pattern in
// `memory/v2/__tests__/injection.test.ts` so we drive the real
// `injectMemoryV2Block` end-to-end without a live backend.
type QdrantResponse = {
  points: Array<{ score?: number; payload: Record<string, unknown> }>;
};
const qdrantState: {
  queryResponses: Record<"dense" | "sparse", QdrantResponse[]>;
} = {
  queryResponses: { dense: [], sparse: [] },
};

class MockQdrantClient {
  constructor(_opts: unknown) {}
  async collectionExists(_name: string) {
    return { exists: true };
  }
  async createCollection() {
    return {};
  }
  async createPayloadIndex() {
    return {};
  }
  async query(
    _name: string,
    params: { using: string; limit: number; filter?: unknown },
  ) {
    // The four-channel hybrid query fires body-dense, body-sparse,
    // summary-dense, summary-sparse in order; both dense channels share
    // the dense queue and both sparse channels share the sparse queue.
    const channel = params.using.endsWith("sparse") ? "sparse" : "dense";
    return qdrantState.queryResponses[channel].shift() ?? { points: [] };
  }
}

mock.module("@qdrant/js-client-rest", () => ({
  QdrantClient: MockQdrantClient,
}));

const embedWithBackendMock = mock(async (_config, texts: string[]) => ({
  provider: "local",
  model: "test-model",
  vectors: texts.map(() => [0.1, 0.2, 0.3]),
}));
const generateSparseEmbeddingMock = mock((_text: string) => ({
  indices: [1, 2, 3],
  values: [0.5, 0.5, 0.5],
}));
const realEmbeddingBackend =
  await import("../../../../persistence/embeddings/embedding-backend.js");
mock.module("../../../../persistence/embeddings/embedding-backend.js", () => ({
  ...realEmbeddingBackend,
  isEmbeddingDimensionAvailable: async () => true,
  embedWithBackend: embedWithBackendMock,
  generateSparseEmbedding: generateSparseEmbeddingMock,
}));

const realQdrantClient =
  await import("../../../../persistence/embeddings/qdrant-client.js");
mock.module("../../../../persistence/embeddings/qdrant-client.js", () => ({
  ...realQdrantClient,
  resolveQdrantUrl: () => "http://127.0.0.1:6333",
}));

// ---------------------------------------------------------------------------
// Workspace + DB fixtures
// ---------------------------------------------------------------------------

const tmpWorkspace = process.env.CADET_WORKSPACE_DIR!;
beforeAll(() => {
  // Seed v2 layout with a single concept page so the real injection module
  // has something concrete to render. Generic placeholders only.
  mkdirSync(join(tmpWorkspace, "memory", "concepts"), { recursive: true });
  writeFileSync(
    join(tmpWorkspace, "memory", "concepts", "alice-vscode.md"),
    `---\nedges: []\nref_files: []\n---\nAlice prefers VS Code as her editor.`,
  );
});

afterAll(() => {
  mock.restore();
});

// ---------------------------------------------------------------------------
// Dynamic imports — must come AFTER the mock.module() calls above so the
// bindings resolve through the stubs.
// ---------------------------------------------------------------------------

const { ConversationGraphMemory, getLiveGraphMemory } =
  await import("./conversation-graph-memory.js");
const { applyNestedDefaults } = await import("../../../../config/loader.js");
const {
  getActiveSections: getV3ActiveSections,
  recordInjected: recordV3Injected,
} = await import("../v3/ever-injected-store.js");
const { _resetMemoryV2QdrantForTests } = await import("../substrate/qdrant.js");
const { hydrate: hydrateActivationState, save: saveActivationState } =
  await import("../v2/activation-store.js");
const { getDb, getMemoryDb, getMemorySqlite } =
  await import("../../../../persistence/db-connection.js");
const { initializeDb } = await import("../../../../persistence/db-init.js");
const { conversations } =
  await import("../../../../persistence/schema/conversations.js");
const { memorySummaries } =
  await import("../../../../persistence/schema/memory-core.js");
await initializeDb();
const { ensureMemoryV3InjectedSectionsSchema } =
  await import("../v3/plugin-schema.js");
ensureMemoryV3InjectedSectionsSchema(getMemorySqlite()!);

function makeConfig(
  v2Enabled: boolean,
  memoryEnabled = true,
  v3Live = false,
): AssistantConfig {
  // Pin `router.enabled: false` so these tests exercise the activation
  // pipeline. Router-mode coverage lives in `memory/v2/__tests__/injection.test.ts`.
  return applyNestedDefaults({
    memory: {
      enabled: memoryEnabled,
      v2: { enabled: v2Enabled, router: { enabled: false } },
      v3: { live: v3Live },
    },
  });
}

function makeMessages(
  text = "hello there, this is a long enough question",
): Message[] {
  return [
    {
      role: "user",
      content: [{ type: "text" as const, text }],
    },
  ];
}

function makeMemory(): InstanceType<typeof ConversationGraphMemory> {
  // `initialized = true` skips the context-load branch and the
  // `fetchRecentSummaries` DB read it depends on, isolating the per-turn path
  // for these unit tests. Context-load is covered by its own block below.
  const m = new ConversationGraphMemory("conv-test-1");
  m["initialized"] = true;
  return m;
}

/** Stage one set of body and summary dense/sparse hits for each channel of
 *  the activation pipeline (1 candidate query + 3 simBatch channels). Each
 *  `hybridQueryConceptPages` call now fires four sub-queries (body-dense,
 *  body-sparse, summary-dense, summary-sparse) so we push four entries per
 *  channel iteration. Hits without `summary*Score` set produce empty point
 *  lists for the summary channels — fine for tests that only care about body
 *  scoring. */
function stageTurn(
  hits: Array<{
    slug: string;
    denseScore?: number;
    sparseScore?: number;
    summaryDenseScore?: number;
    summarySparseScore?: number;
  }>,
): void {
  for (let i = 0; i < 4; i++) {
    qdrantState.queryResponses.dense.push({
      points: hits
        .filter((h) => h.denseScore !== undefined)
        .map((h) => ({ score: h.denseScore, payload: { slug: h.slug } })),
    });
    qdrantState.queryResponses.sparse.push({
      points: hits
        .filter((h) => h.sparseScore !== undefined)
        .map((h) => ({ score: h.sparseScore, payload: { slug: h.slug } })),
    });
    qdrantState.queryResponses.dense.push({
      points: hits
        .filter((h) => h.summaryDenseScore !== undefined)
        .map((h) => ({
          score: h.summaryDenseScore,
          payload: { slug: h.slug },
        })),
    });
    qdrantState.queryResponses.sparse.push({
      points: hits
        .filter((h) => h.summarySparseScore !== undefined)
        .map((h) => ({
          score: h.summarySparseScore,
          payload: { slug: h.slug },
        })),
    });
  }
}

const noopEvent = () => {};

beforeEach(() => {
  const db = getMemoryDb()!;
  db.run("DELETE FROM activation_state");
  db.run("DELETE FROM conversation_graph_memory_state");
  db.run("DELETE FROM memory_v3_injected_sections");
  qdrantState.queryResponses.dense.length = 0;
  qdrantState.queryResponses.sparse.length = 0;
  loadContextMemoryMock.mockClear();
  retrieveForTurnMock.mockClear();
  embedWithBackendMock.mockClear();
  generateSparseEmbeddingMock.mockClear();
  _resetMemoryV2QdrantForTests();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ConversationGraphMemory.prepareMemory — v2 routing (per-turn path)", () => {
  test("config off → v2 not run, messages unchanged", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(false);
    const messages = makeMessages();

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("per-turn");
    expect(result.injectedBlockText).toBeNull();
    expect(result.runMessages).toEqual(messages);
  });

  test("separate routing history directs v1 retrieval without replacing model history", async () => {
    const memory = makeMemory();
    const config = makeConfig(false);
    const callerText = "What is my preferred editor?";
    const continuationText = "Continue the answer.";
    const routingMessages = makeMessages(callerText);
    const messages: Message[] = [
      ...routingMessages,
      {
        role: "assistant",
        content: [{ type: "text", text: "Let me check that." }],
      },
      {
        role: "user",
        content: [{ type: "text", text: continuationText }],
      },
    ];

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
      routingMessages,
    );

    expect(retrieveForTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({ userLastMessage: callerText }),
    );
    expect(result.runMessages).toEqual(messages);
  });

  test("config on → v2 block prepended, mode is per-turn", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(true);
    const messages = makeMessages("Tell me about Alice's editor preferences");

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("per-turn");
    expect(result.injectedBlockText).not.toBeNull();
    expect(result.injectedBlockText).not.toContain("<memory>");
    expect(result.injectedBlockText).toContain(
      "# memory/concepts/alice-vscode.md",
    );

    // The leading content block on the user message is the v2 block,
    // wrapped exactly once.
    const lastMsg = result.runMessages[result.runMessages.length - 1];
    expect(lastMsg?.role).toBe("user");
    const firstBlock = lastMsg?.content[0];
    expect(firstBlock?.type).toBe("text");
    if (firstBlock?.type !== "text") {
      throw new Error("unexpected block type");
    }
    expect(firstBlock.text.startsWith("<memory>\n")).toBe(true);
    expect(firstBlock.text.endsWith("\n</memory>")).toBe(true);
    // No nested wrapper.
    expect(firstBlock.text.match(/<memory>/g)?.length).toBe(1);

    // v1 retrieval is fully bypassed when v2 is enabled.
    expect(retrieveForTurnMock).not.toHaveBeenCalled();
  });

  test("reinjectCachedMemory after v2 injection wraps exactly once (no double-wrap)", async () => {
    // Regression for the double-wrap bug: v2 cached `lastInjectedBlock`
    // already wrapped, then `reinjectCachedMemory` re-wrapped via
    // `injectTextBlock`, producing `<memory>\n<memory>\n...\n</memory>\n</memory>`.
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(true);
    const messages = makeMessages("Tell me about Alice's editor preferences");

    const initial = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );
    expect(initial.injectedBlockText).not.toBeNull();

    // Simulate post-compaction: caller re-runs `applyRuntimeInjections`
    // (which strips memory injections) and then asks for the cached
    // memory to be re-prepended.
    const reinjected = memory.reinjectCachedMemory(messages);
    const lastMsg = reinjected.runMessages[reinjected.runMessages.length - 1];
    const firstBlock = lastMsg?.content[0];
    expect(firstBlock?.type).toBe("text");
    if (firstBlock?.type !== "text") {
      throw new Error("unexpected block type");
    }
    expect(firstBlock.text.startsWith("<memory>\n")).toBe(true);
    expect(firstBlock.text.endsWith("\n</memory>")).toBe(true);
    expect(firstBlock.text.match(/<memory>/g)?.length).toBe(1);
    expect(firstBlock.text.match(/<\/memory>/g)?.length).toBe(1);
    expect(firstBlock.text).toContain("# memory/concepts/alice-vscode.md");
  });

  test("per-turn dense embedding is computed from combined assistant+user text", async () => {
    // Short referential follow-ups ("do that one") carry no semantic signal
    // on their own — the dense PKB query embedding must mirror v1's
    // `retrieveForTurn` and combine the prior assistant turn so hint search
    // still resolves what "that one" refers to. The sparse vector matches
    // v1 by using the user message alone so lexical signal isn't diluted.
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(true);
    const assistantText =
      "Alice prefers VS Code as her editor — she finds the extension ecosystem unmatched.";
    const userText = "do that one";
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text" as const, text: "what editors did we cover?" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text" as const, text: assistantText }],
      },
      { role: "user", content: [{ type: "text" as const, text: userText }] },
    ];

    await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    // v1's `retrieveForTurn` joins assistantLast + userLast with "\n\n" and
    // embeds the combined string as the dense query vector. Assert the v2
    // path makes the exact same embed call somewhere during this turn.
    const expectedCombined = `${assistantText}\n\n${userText}`;
    const matchingCall = embedWithBackendMock.mock.calls.find((call) => {
      const texts = call[1];
      return texts.length === 1 && texts[0] === expectedCombined;
    });
    expect(matchingCall).toBeDefined();

    // Sparse embedding for the per-turn query uses userLast only.
    expect(generateSparseEmbeddingMock.mock.calls).toContainEqual([userText]);
    expect(
      generateSparseEmbeddingMock.mock.calls.some((call) =>
        call[0].includes(assistantText),
      ),
    ).toBe(false);
  });

  test("separate routing history directs v2 retrieval while injection stays on model history", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(true);
    const callerText = "What is my preferred editor?";
    const continuationText = "Continue the answer.";
    const routingMessages = makeMessages(callerText);
    const messages: Message[] = [
      ...routingMessages,
      {
        role: "assistant",
        content: [{ type: "text", text: "Let me check that." }],
      },
      {
        role: "user",
        content: [{ type: "text", text: continuationText }],
      },
    ];

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
      routingMessages,
    );

    expect(generateSparseEmbeddingMock.mock.calls).toContainEqual([callerText]);
    expect(generateSparseEmbeddingMock.mock.calls).not.toContainEqual([
      continuationText,
    ]);
    const tail = result.runMessages[result.runMessages.length - 1];
    expect(tail?.role).toBe("user");
    expect(tail?.content).toContainEqual({
      type: "text",
      text: continuationText,
    });
    expect(tail?.content[0]).toEqual(expect.objectContaining({ type: "text" }));
    if (tail?.content[0]?.type !== "text") {
      throw new Error("unexpected block type");
    }
    expect(tail.content[0].text).toContain("# memory/concepts/alice-vscode.md");
  });

  test("config on with empty Qdrant hits → no retrieved concepts in the v2 block, v1 fallback skipped", async () => {
    // No `stageTurn` call — every channel returns `{ points: [] }` so the
    // candidate set is empty and retrieval contributes nothing. Always-candidate
    // skills are pinned rather than retrieved, so the block may still carry
    // their cards; what must be absent is any retrieved concept section.
    const memory = makeMemory();
    const config = makeConfig(true);
    const messages = makeMessages();

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.injectedBlockText ?? "").not.toContain("# memory/concepts/");
    expect(JSON.stringify(result.runMessages)).not.toContain(
      "memory/concepts/",
    );
    expect(retrieveForTurnMock).not.toHaveBeenCalled();
  });
});

describe("ConversationGraphMemory.prepareMemory — v2 routing (context-load path)", () => {
  test("config on → v2 fires with mode=context-load", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    // Fresh memory → initialized=false → runContextLoad branch.
    const memory = new ConversationGraphMemory("conv-test-cl");
    const config = makeConfig(true);
    const messages = makeMessages("first message of the conversation here");

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("context-load");
    expect(result.injectedBlockText).not.toBeNull();
    expect(result.injectedBlockText).toContain(
      "# memory/concepts/alice-vscode.md",
    );
    // injectedBlockText is the unwrapped inner content; the wrapper is
    // applied at injection time on the run message.
    expect(result.injectedBlockText).not.toContain("<memory>");
    const lastMsg = result.runMessages[result.runMessages.length - 1];
    const firstBlock = lastMsg?.content[0];
    if (firstBlock?.type !== "text") {
      throw new Error("unexpected block type");
    }
    expect(firstBlock.text.match(/<memory>/g)?.length).toBe(1);

    // v1 retrieval is fully bypassed when v2 is enabled.
    expect(loadContextMemoryMock).not.toHaveBeenCalled();
  });

  test("config off → v2 not run on first turn either", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = new ConversationGraphMemory("conv-test-cl-off");
    const config = makeConfig(false);
    const messages = makeMessages("first message of the conversation here");

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("context-load");
    expect(result.injectedBlockText).toBeNull();
  });
});

describe("ConversationGraphMemory.prepareMemory — v3-live suppresses the v2 engine", () => {
  // `memory.v2.enabled` defaults true and stays set on v3-live assistants, so
  // the dispatch must NOT read it directly: with v3 live, the v2
  // router/activation pipeline (and its activation-log/injection-event
  // writes) must not run even though the flag is on. This covers every
  // `prepareMemory` caller, including ones without their own v3 guard (the
  // persona workflow-leaf runner).
  test("per-turn: v3 live with v2.enabled=true → v2 not routed, v1 fallback taken", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(true, true, true);
    const messages = makeMessages("Tell me about Alice's editor preferences");

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("per-turn");
    expect(result.injectedBlockText).toBeNull();
    expect(result.runMessages).toEqual(messages);
    // Dispatch falls through to the v1 retriever (its stub returns zero
    // nodes) instead of routing into the v2 engine.
    expect(retrieveForTurnMock).toHaveBeenCalled();
    // The v2 activation pipeline embeds its hybrid queries through the
    // embedding backend; zero calls proves the pipeline never started.
    expect(embedWithBackendMock).not.toHaveBeenCalled();
    // And it persisted no activation state for the conversation.
    expect(await hydrateActivationState("conv-test-1")).toBeNull();
  });

  test("context-load: v3 live with v2.enabled=true → v2 not routed, v1 fallback taken", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = new ConversationGraphMemory("conv-test-v3-cl");
    const config = makeConfig(true, true, true);
    const messages = makeMessages("first message of the conversation here");

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("context-load");
    expect(result.injectedBlockText).toBeNull();
    expect(loadContextMemoryMock).toHaveBeenCalled();
    expect(embedWithBackendMock).not.toHaveBeenCalled();
    expect(await hydrateActivationState("conv-test-v3-cl")).toBeNull();
  });
});

describe("ConversationGraphMemory.prepareMemory — memory.enabled gate", () => {
  test("memory.enabled=false short-circuits per-turn path: mode=none, no injection, v2/v1 not called", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = makeMemory();
    const config = makeConfig(true, false);
    const messages = makeMessages();

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("none");
    expect(result.injectedBlockText).toBeNull();
    expect(result.runMessages).toEqual(messages);
    expect(retrieveForTurnMock).not.toHaveBeenCalled();
    expect(loadContextMemoryMock).not.toHaveBeenCalled();
  });

  test("memory.enabled=false short-circuits context-load path: mode=none, no injection, v2/v1 not called", async () => {
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);

    const memory = new ConversationGraphMemory("conv-test-master-off");
    const config = makeConfig(true, false);
    const messages = makeMessages("first message of the conversation here");

    const result = await memory.prepareMemory(
      messages,
      config,
      new AbortController().signal,
      noopEvent,
    );

    expect(result.mode).toBe("none");
    expect(result.injectedBlockText).toBeNull();
    expect(result.runMessages).toEqual(messages);
    expect(loadContextMemoryMock).not.toHaveBeenCalled();
    expect(retrieveForTurnMock).not.toHaveBeenCalled();
  });
});

describe("ConversationGraphMemory.onCompacted — v2 activation eviction", () => {
  test("clears everInjected so a previously-injected slug can re-attach", async () => {
    // Without this wiring, `selectInjections` keeps subtracting the slug from
    // every per-turn delta even though compaction discarded the cached
    // `<memory>` attachment that previously made it visible.
    const conversationId = "conv-test-evict";
    const memory = new ConversationGraphMemory(conversationId);
    const config = makeConfig(true);

    // Turn 1 — context-load fires (initialized=false), injecting alice-vscode.
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);
    const initial = await memory.prepareMemory(
      makeMessages("Tell me about Alice's editor preferences"),
      config,
      new AbortController().signal,
      noopEvent,
    );
    expect(initial.injectedBlockText).toContain(
      "# memory/concepts/alice-vscode.md",
    );

    const before = await hydrateActivationState(conversationId);
    expect(before?.everInjected.map((e) => e.slug)).toContain("alice-vscode");

    // Seed a memory-v3 section record too: the same trigger clears it (the
    // frozen section blocks those pages rode were just compacted away).
    recordV3Injected(conversationId, [
      { slug: "alice-vscode", key: "", bytes: 100 },
    ]);
    expect(getV3ActiveSections(conversationId)).toEqual(
      new Map([["alice-vscode", new Set([""])]]),
    );

    await memory.onCompacted(1);

    const after = await hydrateActivationState(conversationId);
    expect(after?.everInjected).toEqual([]);
    expect(getV3ActiveSections(conversationId)).toEqual(new Map());

    // Turn 2 — same Qdrant relevance. With everInjected cleared the slug
    // should appear again in the injection block (re-attached on the new
    // user message after compaction).
    stageTurn([{ slug: "alice-vscode", denseScore: 0.9 }]);
    const next = await memory.prepareMemory(
      makeMessages("And what about Alice's editor again?"),
      config,
      new AbortController().signal,
      noopEvent,
    );
    expect(next.injectedBlockText).toContain(
      "# memory/concepts/alice-vscode.md",
    );
  });

  test("clears everInjected entries whose turn exceeds the tracker's currentTurn (zombie drift)", async () => {
    // Regression: under the prior turn-bounded eviction, entries with `turn >
    // tracker.currentTurn` survived `onCompacted` forever. This can happen
    // after a non-graceful shutdown: `everInjected` is persisted every turn
    // while the tracker snapshot is only persisted on graceful dispose, so a
    // SIGKILL'd session followed by a reload restores the tracker from an
    // older snapshot with a lower currentTurn while keeping the high-turn
    // entries on disk.
    const conversationId = "conv-test-zombie-drift";
    const memory = new ConversationGraphMemory(conversationId);

    // Seed the simulated post-crash state directly: tracker stays at
    // currentTurn=0 (default for a fresh ConversationGraphMemory), while the
    // persisted row carries everInjected entries from turns 10 and 20 (left
    // over from a prior session that never disposed cleanly).
    await saveActivationState(conversationId, {
      messageId: "msg-zombie",
      state: {},
      everInjected: [
        { slug: "alice-vscode", turn: 10 },
        { slug: "bob-pkg-mgr", turn: 20 },
      ],
      currentTurn: 0,
      updatedAt: 1,
    });

    await memory.onCompacted(0);

    const after = await hydrateActivationState(conversationId);
    expect(after?.everInjected).toEqual([]);
  });
});

describe("ConversationGraphMemory live registry", () => {
  test("a constructed handle is discoverable by its conversation id", () => {
    /**
     * Tests that constructing a handle registers it so it can be looked up.
     */

    // GIVEN a conversation id
    const conversationId = `conv-registry-${crypto.randomUUID()}`;

    // WHEN a graph handle is constructed for it
    const handle = new ConversationGraphMemory(conversationId);

    // THEN the registry returns that exact instance
    expect(getLiveGraphMemory(conversationId)).toBe(handle);
  });

  test("dispose removes the handle from the registry", () => {
    /**
     * Tests that disposing a handle unregisters it.
     */

    // GIVEN a registered graph handle
    const conversationId = `conv-registry-${crypto.randomUUID()}`;
    const handle = new ConversationGraphMemory(conversationId);

    // WHEN it is disposed
    handle.dispose();

    // THEN the registry no longer resolves the conversation id
    expect(getLiveGraphMemory(conversationId)).toBeUndefined();
  });

  test("missing id and undefined id both resolve to undefined", () => {
    /**
     * Tests the lookup's absence handling for unknown and undefined keys.
     */

    // GIVEN no handle registered for these keys
    // WHEN the registry is queried with an unknown id and with undefined
    // THEN both resolve to undefined (the hook treats absence as "no graph")
    expect(
      getLiveGraphMemory(`conv-never-${crypto.randomUUID()}`),
    ).toBeUndefined();
    expect(getLiveGraphMemory(undefined)).toBeUndefined();
  });

  test("recreating for the same id replaces the registered handle", () => {
    /**
     * Tests that the latest constructed handle wins for a conversation id.
     */

    // GIVEN a handle already registered for a conversation id
    const conversationId = `conv-registry-${crypto.randomUUID()}`;
    new ConversationGraphMemory(conversationId);

    // WHEN a second handle is constructed for the same id
    const recreated = new ConversationGraphMemory(conversationId);

    // THEN the registry resolves to the most recent instance
    expect(getLiveGraphMemory(conversationId)).toBe(recreated);
  });

  test("disposing a stale handle does not evict the current one", () => {
    /**
     * Tests the dispose guard during an eviction + recreation race: a stale
     * handle must not delete the live entry that now points at a newer handle.
     */

    // GIVEN a superseded (stale) handle and the current handle for one id
    const conversationId = `conv-registry-${crypto.randomUUID()}`;
    const stale = new ConversationGraphMemory(conversationId);
    const current = new ConversationGraphMemory(conversationId);

    // WHEN the stale handle is disposed
    stale.dispose();

    // THEN the registry still resolves to the current handle
    expect(getLiveGraphMemory(conversationId)).toBe(current);
  });

  test("records and exposes the PKB query vector pair from the registry", () => {
    /**
     * Tests that the dense/sparse PKB query pair recorded during retrieval is
     * readable off the same live handle the PKB-reminder injector looks up.
     */

    // GIVEN a registered graph handle with no recorded vectors yet
    const conversationId = `conv-registry-${crypto.randomUUID()}`;
    const handle = new ConversationGraphMemory(conversationId);
    expect(handle.pkbQueryVector).toBeUndefined();
    expect(handle.pkbSparseVector).toBeUndefined();

    // WHEN a retrieval records the turn's dense/sparse pair
    const dense = [0.1, 0.2, 0.3];
    const sparse = { indices: [0, 2], values: [0.5, 0.9] };
    handle.recordPkbQueryVectors(dense, sparse);

    // THEN a registry consumer reads back the same pair by conversation id
    const looked = getLiveGraphMemory(conversationId);
    expect(looked?.pkbQueryVector).toBe(dense);
    expect(looked?.pkbSparseVector).toBe(sparse);
  });
});

const CURRENT = "conv-current";

function seedConversation(id: string, type: string): void {
  getDb()
    .insert(conversations)
    .values({ id, conversationType: type, createdAt: 0, updatedAt: 0 })
    .run();
}

function seedSummary(
  scopeKey: string,
  summary: string,
  updatedAt: number,
): void {
  getMemoryDb()!
    .insert(memorySummaries)
    .values({
      id: `sum-${scopeKey}`,
      scope: "conversation",
      scopeKey,
      summary,
      tokenEstimate: 10,
      version: 1,
      startAt: 0,
      endAt: updatedAt,
      createdAt: updatedAt,
      updatedAt,
    })
    .run();
}

function recentSummaries(): string[] {
  const cgm = new ConversationGraphMemory(CURRENT);
  return cgm["fetchRecentSummaries"]();
}

describe("fetchRecentSummaries", () => {
  beforeEach(() => {
    getMemoryDb()!.delete(memorySummaries).run();
    getDb().delete(conversations).run();
  });

  test("returns the 3 most-recent user summaries and no background when 3+ users exist", () => {
    ["u1", "u2", "u3", "u4"].forEach((id, i) => {
      seedConversation(id, "standard");
      seedSummary(id, `user ${id}`, 100 + i); // u4 is newest at 103
    });
    // A background summary that is newer than every user summary must still be
    // dropped once 3 user summaries are available.
    seedConversation("b1", "background");
    seedSummary("b1", "bg b1", 1000);

    expect(recentSummaries()).toEqual(["user u4", "user u3", "user u2"]);
  });

  test("fills the remaining slot with the single most-recent background when fewer than 3 users", () => {
    seedConversation("u1", "standard");
    seedSummary("u1", "user u1", 200);
    seedConversation("u2", "standard");
    seedSummary("u2", "user u2", 100);
    seedConversation("b1", "background");
    seedSummary("b1", "bg b1", 300); // newest overall
    seedConversation("b2", "scheduled");
    seedSummary("b2", "bg b2", 250);

    expect(recentSummaries()).toEqual(["user u1", "user u2", "bg b1"]);
  });

  test("returns a single background summary when there are no user summaries", () => {
    seedConversation("b1", "background");
    seedSummary("b1", "bg b1", 100);
    seedConversation("b2", "scheduled");
    seedSummary("b2", "bg b2", 200); // newest

    expect(recentSummaries()).toEqual(["bg b2"]);
  });

  test("excludes the current conversation and orphan summaries", () => {
    seedSummary(CURRENT, "self summary", 500); // excluded: current conversation
    seedSummary("orphan", "orphan summary", 400); // excluded: no conversation row
    seedConversation("u1", "standard");
    seedSummary("u1", "user u1", 100);

    expect(recentSummaries()).toEqual(["user u1"]);
  });

  test("orders results most-recent first by updatedAt", () => {
    seedConversation("a", "standard");
    seedSummary("a", "older", 100);
    seedConversation("b", "standard");
    seedSummary("b", "newer", 200);

    expect(recentSummaries()).toEqual(["newer", "older"]);
  });

  test("returns an empty list when there are no summaries", () => {
    expect(recentSummaries()).toEqual([]);
  });

  test("pages past a full page of newer background summaries to find users", () => {
    // 3 (older) user summaries, then more than one page of newer background
    // summaries. A single fixed window would cut the user rows off; paging must
    // walk past the first background-only page to return them.
    seedConversation("u1", "standard");
    seedSummary("u1", "user u1", 1);
    seedConversation("u2", "standard");
    seedSummary("u2", "user u2", 2);
    seedConversation("u3", "standard");
    seedSummary("u3", "user u3", 3);
    for (let i = 0; i < 250; i++) {
      seedConversation(`bg${i}`, "background");
      seedSummary(`bg${i}`, `bg ${i}`, 100 + i); // all newer than the users
    }
    expect(recentSummaries()).toEqual(["user u3", "user u2", "user u1"]);
  });
});
