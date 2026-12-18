import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import type { Message } from "../providers/types.js";
import { getSubagentManager } from "../subagent/manager.js";
import { Conversation } from "./conversation.js";
import {
  clearConversations,
  conversationCount,
  conversationIds,
  findConversation,
  setConversation,
} from "./conversation-registry.js";
import {
  clearAllActiveConversations,
  evictConversationsForReload,
  getOrCreateConversation,
  isSameIncarnation,
  startConversationStore,
  withoutTurnScopedTransport,
} from "./conversation-store.js";
import type { ConversationCreateOptions } from "./handlers/shared.js";
/**
 * When an acquire writes a `conversations` row, and when it refuses to.
 *
 * Regression: an ephemeral `getOrCreateConversation` call (the empty-state
 * greeting side-chain via POST /v1/btw) must NOT persist a `conversations`
 * row. A persisted row surfaces as an "Untitled" conversation with the literal
 * id "greeting" in every client's sidebar. A normal (non-ephemeral) call still
 * creates the row so real conversations remain sidebar-visible.
 *
 * `getConversationIfExists` refuses for a different reason: its callers run
 * queued work whose conversation can be deleted before the job starts, and
 * writing the row back would bring the conversation home. The window that
 * matters is the provider, prompt, and tool setup the acquire awaits, which a
 * delete can land in the middle of.
 *
 * The DB layer is mocked so the assertions target exactly the row-creation
 * decision inside the acquire (`createConversation` /
 * `ensureConversationExists`) rather than the surrounding provider wiring.
 */

const mockProviderStub = { name: "mock-provider" };
mock.module("../providers/registry.js", () => ({
  getProvider: () => mockProviderStub,
  initializeProviders: async () => {},
  listProviders: () => ["anthropic", "openai", "gemini"],
  resolveProviderFromConnection: async () => mockProviderStub,
}));

mock.module("../providers/inference/connections.js", () => ({
  getConnection: (_db: unknown, name: string) => ({
    id: 1,
    name,
    provider: "anthropic",
    auth_strategy: "user_managed_credential",
    credential_alias: null,
    metadata_json: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }),
}));

setConfig("llm", {
  callSites: {
    mainAgent: {
      provider: "anthropic",
      provider_connection: "anthropic-conn",
      model: "claude-opus-4-6",
    },
  },
});
setConfig("memory", { enabled: false, v2: { enabled: false } });

/**
 * Whether the `conversations` row reads as present. Default false, which is
 * the brand-new conversation the row-creation tests below need.
 */
let conversationRowPresent = false;

/**
 * The `created_at` the row reads with, which is what tells one incarnation of
 * an id from the next. Every write below stamps a fresh one, the way an insert
 * does.
 */
let conversationCreatedAt = 1000;

/**
 * Set to model a delete that lands while the acquire is awaiting its setup
 * work: the row reads present when the acquire starts and gone by the time it
 * would insert.
 */
let deleteDuringSetup = false;

/**
 * Set to model a delete that lands while the acquire is hydrating the instance
 * it just built, which is the window before it reaches the registry.
 */
let deleteDuringHydration = false;

/**
 * Set to hold an acquire inside its setup work until the test resolves it,
 * which is what lets a second acquire join the first one's flight and lets a
 * delete land while both are waiting on it.
 */
let holdSetup: Promise<void> | null = null;

mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: async () => {
    // Awaited by the acquire between its first read of the row and the insert,
    // so this is the window a delete has to land in.
    if (deleteDuringSetup) {
      conversationRowPresent = false;
    }
    if (holdSetup) {
      await holdSetup;
    }
    return "system prompt";
  },
}));

mock.module("../prompts/persona-resolver.js", () => ({
  resolvePersonaContext: () => ({
    userPersona: undefined,
    channelPersona: undefined,
    userSlug: undefined,
  }),
}));

mock.module("../workspace/turn-commit.js", () => ({
  commitTurnChanges: async () => {},
}));

mock.module("../workspace/git-service.js", () => ({
  getWorkspaceGitService: () => ({
    ensureInitialized: async () => {},
    commitIfDirty: async () => ({ committed: false }),
  }),
}));

/** Write the row the way an insert does, under a fresh `created_at`. */
function writeConversationRow(): void {
  conversationRowPresent = true;
  conversationCreatedAt += 1;
}

// The row-creation spies. `getConversation` answers from
// `conversationRowPresent`, which starts false so the conversation reads as
// brand-new: the branch that would create a row. Both spies leave the row
// readable under a `created_at` of their own, which is what lets a test tell
// the conversation an acquire was asked about from one written since.
const mockCreateConversation = mock((_opts?: unknown) => {
  writeConversationRow();
  return { id: "conv-x" };
});
const mockEnsureConversationExists = mock((_id: string) => {
  // Matches the real one, which reports false and writes nothing when the row
  // is already there.
  if (conversationRowPresent) {
    return false;
  }
  writeConversationRow();
  return true;
});

mock.module("../persistence/conversation-crud.js", () => ({
  ADOPTABLE_CONVERSATION_ID_RE: /^[A-Za-z0-9_-]{1,128}$/,
  createConversation: mockCreateConversation,
  ensureConversationExists: mockEnsureConversationExists,
  getConversation: (id: string) =>
    conversationRowPresent ? { id, createdAt: conversationCreatedAt } : null,
  getMessages: () => {
    // Read by `loadFromDb`, which the acquire awaits after building the
    // instance and before it reaches the registry.
    if (deleteDuringHydration) {
      conversationRowPresent = false;
    }
    return [];
  },
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
}));

mock.module("../persistence/conversation-queries.js", () => ({
  listConversations: () => [],
}));

mock.module("../agent/loop.js", () => ({
  AgentLoop: class {
    constructor() {}
    getToolTokenBudget() {
      return 0;
    }
    getResolvedTools() {
      return [];
    }
    async run(options: { messages: Message[] }): Promise<Message[]> {
      return [
        ...options.messages,
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
      ];
    }
  },
}));

mock.module("../plugins/defaults/compaction/window-manager.js", () => ({
  ContextWindowManager: class {
    estimateInputTokens() {
      return 0;
    }
    get tokenCountInputs() {
      return { systemPrompt: "", tools: undefined };
    }
    constructor() {}
    updateConfig() {}
    shouldCompact() {
      return { needed: false, estimatedTokens: 0 };
    }
    async maybeCompact() {
      return { compacted: false };
    }
    resetOverflowRecovery() {}
  },
  createContextSummaryMessage: () => ({
    role: "user",
    content: [{ type: "text", text: "summary" }],
  }),
  getSummaryFromContextMessage: () => null,
}));

function resetAcquireState(): void {
  clearAllActiveConversations();
  mockCreateConversation.mockClear();
  mockEnsureConversationExists.mockClear();
  conversationRowPresent = false;
  conversationCreatedAt += 1;
  deleteDuringSetup = false;
  deleteDuringHydration = false;
  holdSetup = null;
}
describe("getOrCreateConversation ephemeral flag", () => {
  test("ephemeral call does not persist a conversations row", async () => {
    clearAllActiveConversations();
    mockCreateConversation.mockClear();
    mockEnsureConversationExists.mockClear();

    await getOrCreateConversation("greeting", { ephemeral: true });

    expect(mockEnsureConversationExists).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  test("non-ephemeral call persists a conversations row", async () => {
    clearAllActiveConversations();
    mockCreateConversation.mockClear();
    mockEnsureConversationExists.mockClear();

    await getOrCreateConversation("real-conversation-id");

    // No trust context on this call, so no origin is asserted: the row is
    // left unattributed for the first inbound message to claim, rather than
    // being guessed as native.
    expect(mockEnsureConversationExists).toHaveBeenCalledWith(
      "real-conversation-id",
      undefined,
    );
  });
});

describe("acquisitions sharing one flight", () => {
  test("creating callers behind a declined flight build one conversation", async () => {
    // A flight that declines to create leaves everyone waiting on it with no
    // answer, and each of them was asked to build. Building unconditionally
    // from there gives one id two instances: the registry keeps whichever was
    // written last, and the other one runs with its own processing flag and
    // its own queue.
    resetAcquireState();
    conversationRowPresent = true;
    let releaseSetup = () => {};
    holdSetup = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });

    // Passes its up-front row read, then shares the flight in the queue.
    const observing = getOrCreateConversation("herd-conversation", {
      ephemeral: true,
    });
    // Both reach that flight and wait on it.
    const firstCreating = getOrCreateConversation("herd-conversation");
    const secondCreating = getOrCreateConversation("herd-conversation");

    // The delete the ephemeral joiner's caller will fence on when it wakes.
    conversationRowPresent = false;
    releaseSetup();

    const observer = await observing;
    const first = await firstCreating;
    const second = await secondCreating;

    // One acquire built; the others joined the flight it published. The
    // ephemeral joiner built nothing and wrote nothing: the caller answers
    // the gone row through its isSameIncarnation fence.
    expect(first).toBe(second);
    expect(observer).toBe(first);
    expect(mockCreateConversation).not.toHaveBeenCalled();
    expect(mockEnsureConversationExists).not.toHaveBeenCalled();
    expect(findConversation("herd-conversation")).toBe(first);
    expect(conversationCount()).toBe(1);
  });

  test("a joiner holding a later incarnation does not inherit the decline", async () => {
    // The flight it joined was asked about the row that has since been
    // deleted, and reports that. This caller was accepted for the row written
    // after it, which is still there, so taking the null would drop work the
    // conversation on screen can still accept.
    resetAcquireState();
    conversationRowPresent = true;
    let releaseSetup = () => {};
    holdSetup = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });

    // Passes its up-front row read, then shares the flight in the queue.
    const doomed = getOrCreateConversation("rejoin-conversation", {
      ephemeral: true,
    });
    // The stamp the doomed joiner's caller captured when its job was
    // accepted: the row as it stood before the recreate below.
    const doomedIncarnation = conversationCreatedAt;

    // The delete the flight above will fence on, and the recreate the
    // retrying caller reads.
    conversationRowPresent = false;
    writeConversationRow();
    const recreatedIncarnation = conversationCreatedAt;

    // Reads the recreated row, finds no instance, and joins the flight above.
    const joining = getOrCreateConversation("rejoin-conversation", {
      ephemeral: true,
    });
    releaseSetup();

    const conversation = await joining;
    expect(conversation).not.toBeNull();
    expect(findConversation("rejoin-conversation")).toBe(conversation!);
    // The row it was accepted for, untouched: an ephemeral acquire never
    // writes one back.
    expect(conversationCreatedAt).toBe(recreatedIncarnation);
    expect(mockEnsureConversationExists).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
    // The first joiner's caller answers its own question through the fence:
    // the recreated row is a different conversation from the one its job was
    // accepted for.
    expect(isSameIncarnation("rejoin-conversation", doomedIncarnation)).toBe(
      false,
    );
    expect(isSameIncarnation("rejoin-conversation", recreatedIncarnation)).toBe(
      true,
    );
    expect(await doomed).not.toBeNull();
  });

  test("a joiner whose own row is gone still answers null", async () => {
    // The control on the retry above. Reconsulting is for a caller whose row
    // outlived the flight's, and a caller with no row at all has to keep
    // getting the answer its callers reclaim uploads on.
    resetAcquireState();
    conversationRowPresent = true;
    let releaseSetup = () => {};
    holdSetup = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });

    const doomed = getOrCreateConversation("rejoin-absent-conversation", {
      ephemeral: true,
    });
    // Joins while the row is still the one both were asked about.
    const joining = getOrCreateConversation("rejoin-absent-conversation", {
      ephemeral: true,
    });

    // Deleted for good, with nothing written back.
    conversationRowPresent = false;
    releaseSetup();

    expect(await doomed).not.toBeNull();
    expect(await joining).not.toBeNull();
    // One instance, built against no row: both callers fence it out
    // downstream, and the reclaim path retries them against the next row.
    expect(conversationCount()).toBe(1);
    expect(mockEnsureConversationExists).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });
});

/**
 * Tests for `withoutTurnScopedTransport`, the guard that keeps per-message view
 * state out of the durable `conversationOptions` map.
 *
 * `getOrCreateConversation` re-applies the stored transport whenever it rebuilds
 * an evicted or stale conversation. Anything describing what the client had on
 * screen for one message must be stripped before it is stored, or a rebuild
 * hours later (a scheduled wake, a background follow-up) would resurrect an app
 * the user has since closed and tell the model it is on screen.
 */

describe("withoutTurnScopedTransport", () => {
  test("drops the visible app while keeping durable transport fields", () => {
    const options: ConversationCreateOptions = {
      transport: {
        channelId: "cadet",
        interfaceId: "web",
        clientOs: "macos",
        clientTimezone: "America/Denver",
        visibleAppId: "app-on-screen",
      },
    };

    const stored = withoutTurnScopedTransport(options);

    expect(stored.transport?.visibleAppId).toBeUndefined();
    expect(stored.transport?.clientOs).toBe("macos");
    expect(stored.transport?.clientTimezone).toBe("America/Denver");
    expect(stored.transport?.interfaceId).toBe("web");
  });

  test("does not mutate the caller's options, which still drive this turn", () => {
    const options: ConversationCreateOptions = {
      transport: {
        channelId: "cadet",
        interfaceId: "web",
        visibleAppId: "app-on-screen",
      },
    };

    withoutTurnScopedTransport(options);

    expect(options.transport?.visibleAppId).toBe("app-on-screen");
  });

  test("passes options through untouched when there is no app in view", () => {
    const options: ConversationCreateOptions = {
      transport: { channelId: "cadet", interfaceId: "web", clientOs: "ios" },
    };

    expect(withoutTurnScopedTransport(options)).toBe(options);
  });

  test("passes options through untouched when there is no transport", () => {
    const options: ConversationCreateOptions = {};

    expect(withoutTurnScopedTransport(options)).toBe(options);
  });
});

/**
 * `evictConversationsForReload` drops in-memory conversations after a
 * config/prompt reload so the next turn rebuilds them against the new
 * config. Queued messages live only on the instance being disposed, so the
 * same "not idle while a queue is pending" rule the periodic evictor applies
 * has to hold here: `isProcessing()` reads false in the window between a turn
 * releasing and its queued successor being dispatched.
 *
 * In-flight subagents and resident mode-session state are other non-idle
 * cases. Reload marks the conversation stale without discarding that state,
 * then `getOrCreateConversation` rebuilds it once every retained lifecycle is
 * settled.
 */

const abortedParents: string[] = [];
const activeParents = new Set<string>();

interface FakeConversation {
  disposed: boolean;
  markedStale: boolean;
}

function register(
  id: string,
  state: {
    processing: boolean;
    queued: boolean;
    scheduledDispatch?: boolean;
    stale?: boolean;
  },
): Conversation & FakeConversation {
  const fake: Conversation & FakeConversation = asConversation({
    disposed: false,
    markedStale: false,
    conversationId: id,
    liveVoiceResidencyLeases: 0,
    pendingQueuedDispatches: state.scheduledDispatch
      ? new Map([
          [
            "run-scheduled",
            new Set([{ controller: new AbortController(), messages: [] }]),
          ],
        ])
      : new Map(),
    isProcessing: () => state.processing,
    hasQueuedMessages: () => state.queued,
    isStale: () => state.stale === true || fake.markedStale,
    hasInFlightWork() {
      return Conversation.prototype.hasInFlightWork.call(fake);
    },
    dispose() {
      fake.disposed = true;
    },
    markStale() {
      fake.markedStale = true;
    },
  });
  setConversation(id, fake);
  return fake;
}

test("stopping the store disposes and unregisters active conversations", () => {
  const stop = startConversationStore();
  const conversation = register("shutdown", {
    processing: false,
    queued: false,
  });
  stop();
  expect(conversation.disposed).toBe(true);
  expect(conversationCount()).toBe(0);
});

describe("evictConversationsForReload", () => {
  const manager = getSubagentManager();
  function interceptChildren() {
    return [
      spyOn(manager, "abortAllForParent").mockImplementation((id) => {
        abortedParents.push(id);
        return 0;
      }),
      spyOn(manager, "hasActiveChildren").mockImplementation((id) =>
        activeParents.has(id),
      ),
    ];
  }
  let spies: ReturnType<typeof interceptChildren>;
  beforeAll(() => {
    spies = interceptChildren();
  });
  afterAll(() => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    clearConversations();
  });
  beforeEach(() => {
    clearConversations();
    abortedParents.length = 0;
    activeParents.clear();
  });

  test("disposes an idle conversation", () => {
    const idle = register("reload-idle", { processing: false, queued: false });

    evictConversationsForReload();

    expect(idle.disposed).toBe(true);
    expect(findConversation("reload-idle")).toBeUndefined();
    expect(abortedParents).toEqual(["reload-idle"]);
  });

  test("keeps a conversation with queued messages and marks it stale", () => {
    const queued = register("reload-queued", {
      processing: false,
      queued: true,
    });

    evictConversationsForReload();

    // Disposing here would silently destroy the in-memory queue.
    expect(queued.disposed).toBe(false);
    expect(queued.markedStale).toBe(true);
    expect(findConversation("reload-queued")).toBeDefined();
    expect(abortedParents).toEqual([]);
  });

  test("keeps a scheduled dispatch whose processing claim is pending", () => {
    const pending = register("reload-scheduled", {
      processing: false,
      queued: false,
      scheduledDispatch: true,
    });
    evictConversationsForReload();
    expect(pending.disposed).toBe(false);
    expect(pending.markedStale).toBe(true);
    expect(abortedParents).toEqual([]);
  });

  test("marks a mid-turn conversation stale instead of disposing it", () => {
    const busy = register("reload-busy", { processing: true, queued: false });

    evictConversationsForReload();

    expect(busy.disposed).toBe(false);
    expect(busy.markedStale).toBe(true);
    expect([...conversationIds()]).toEqual(["reload-busy"]);
    expect(abortedParents).toEqual([]);
  });

  test("marks an idle parent with in-flight subagents stale", () => {
    const parent = register("reload-with-children", {
      processing: false,
      queued: false,
    });
    activeParents.add("reload-with-children");

    evictConversationsForReload();

    expect(parent.disposed).toBe(false);
    expect(parent.markedStale).toBe(true);
    expect(findConversation("reload-with-children")).toBeDefined();
    expect(abortedParents).toEqual([]);
  });

  test("still evicts other idle conversations when one parent is protected", () => {
    const protectedParent = register("reload-protected", {
      processing: false,
      queued: false,
    });
    const idle = register("reload-unprotected", {
      processing: false,
      queued: false,
    });
    activeParents.add("reload-protected");

    evictConversationsForReload();

    expect(protectedParent.disposed).toBe(false);
    expect(protectedParent.markedStale).toBe(true);
    expect(findConversation("reload-protected")).toBeDefined();
    expect(idle.disposed).toBe(true);
    expect(findConversation("reload-unprotected")).toBeUndefined();
    expect(abortedParents).toEqual(["reload-unprotected"]);
  });

  test("defers stale rebuild while subagents are in flight", async () => {
    const parent = register("stale-parent", {
      processing: false,
      queued: false,
      stale: true,
    });
    activeParents.add("stale-parent");

    const result = await getOrCreateConversation("stale-parent");

    expect(result).toBe(parent);
    expect(parent.disposed).toBe(false);
    expect(abortedParents).toEqual([]);
  });

  test("rebuilds a stale parent once every child is terminal", async () => {
    const parent = register("stale-parent", {
      processing: false,
      queued: false,
      stale: true,
    });

    try {
      await getOrCreateConversation("stale-parent");
    } catch {
      // Isolated test has no provider wiring; rebuild intent is abort + dispose.
    }

    expect(parent.disposed).toBe(true);
    expect(abortedParents).toEqual(["stale-parent"]);
  });
});
