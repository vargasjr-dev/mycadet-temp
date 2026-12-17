import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import {
  clearHubClients,
  registerHubClient,
} from "../__tests__/helpers/hub-clients.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import {
  createMockProvider,
  textResponse,
} from "../__tests__/helpers/mock-provider.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import type { AssistantEvent } from "../api/index.js";
import type {
  TurnChannelContext,
  TurnInterfaceContext,
} from "../channels/types.js";
import { selectWinningProfile } from "../config/llm-resolver.js";
import { getConfig } from "../config/loader.js";
import { ABORT_WATCHDOG_MS } from "../daemon/abort-watchdog.js";
import { Conversation } from "../daemon/conversation.js";
import { persistUserMessage as persistUserMessageImpl } from "../daemon/conversation-messaging.js";
import {
  deleteConversation,
  setConversation,
} from "../daemon/conversation-registry.js";
import * as realConversationStore from "../daemon/conversation-store.js";
import {
  pendingStandaloneImagePersist,
  persistAmbientSightFrame,
  persistLiveVoicePhoto,
  SIGHT_FRAME_TURN_HOLD_MS,
} from "../live-voice/live-voice-photo.js";
import * as realAttachmentsStore from "../persistence/attachments-store.js";
import { uploadAttachment } from "../persistence/attachments-store.js";
import * as realConversationCrud from "../persistence/conversation-crud.js";
import {
  createConversation,
  getMessages,
  type MessageRow,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  conversations,
  messages,
} from "../persistence/schema/conversations.js";
import { VOICE_ESCALATION_CONTINUATION_MESSAGE_KIND } from "../plugin-api/constants.js";
import {
  assistantEventHub,
  broadcastMessage,
} from "../runtime/assistant-event-hub.js";
import {
  CALL_OPENING_MARKER,
  ESCALATE_VERDICT_TOKEN,
  HOLD_VERDICT_TOKEN,
} from "./voice-control-protocol.js";
import {
  cutFrontDoorContentAtVerdict,
  preSpeechLanguageRuleFragment,
  resolveProcessingWaitMs,
  startVoiceTurn,
  TOOL_RESULT_PREVIEW_MAX_CHARS,
  type VoiceTurnOptions,
} from "./voice-session-bridge.js";
import {
  escalatedContinuationRule,
  ESCALATION_CONTINUATION_CONTENT,
  frontDoorDecisionRule,
} from "./voice-triage-escalate.js";
/**
 * Tests for `startVoiceTurn`'s conversation-lock wait.
 *
 * The bridge waits on `conversation.waitForIdle` (event-driven, resolved
 * from `setProcessing(false)`) instead of polling `isProcessing()` every
 * 50 ms, so a barge-in turn starts on the same tick the prior turn releases
 * the lock. Because the same transition hands the lock to the prior turn's
 * queued-message drain, the bridge also re-checks the lock when queued work
 * is visible and retries a busy persist once — covered by the drain-race
 * suite below. The call-controller re-prompt path matches on the exact error
 * strings, so those are pinned here too. `waitForIdle`'s own semantics are
 * covered by `src/daemon/conversation.test.ts`.
 */

// Capture the real store before Bun rebinds its exports for scripted turns.
const originalGetConversation = realConversationStore.getOrCreateConversation;

// Swapped per-test to hand startVoiceTurn a scripted fake conversation.
let fakeConversation: FakeConversation;

mock.module("../daemon/conversation-store.js", () => ({
  ...realConversationStore,
  getOrCreateConversation: async () => fakeConversation,
}));

// The escalation judge's verdict for front-door legs, scripted per test.
let judgeEscalationCalls: Array<{ utterance: string }> = [];
let judgeEscalationVerdict = false;
// When set, the judge's verdict waits on this before resolving.
let judgeEscalationGate: Promise<void> | null = null;
mock.module("./voice-escalation-judge.js", () => ({
  judgeEscalation: async (args: { utterance: string }) => {
    judgeEscalationCalls.push({ utterance: args.utterance });
    if (judgeEscalationGate) {
      await judgeEscalationGate;
    }
    return {
      escalate: judgeEscalationVerdict,
      outcome: judgeEscalationVerdict ? "escalate" : "clear",
      latencyMs: 0,
    };
  },
}));

const unresolvableProviderNames = new Set<string>();
mock.module("../providers/provider-resolvability.js", () => ({
  dispatchProviderResolvable: (provider: string) =>
    !unresolvableProviderNames.has(provider),
}));

// Attachment hydration for the parked-camera-frame path. Only `att-frame-*`
// ids exist; anything else resolves to nothing, which is how an id the client
// invented reaches the bridge. `collectedAttachmentIds` is the store's other
// half: the fake `deleteMessageById` below writes into it under the real
// orphan rule, so an id the cleanup ate stops resolving here, exactly as a
// deleted attachment row would.

const collectedAttachmentIds = new Set<string>();

let getMessageByIdImpl: (
  messageId: string,
  conversationId?: string,
) => MessageRow | null = () => null;
// Attachment ids each persisted message links, so the fake delete below can
// apply the orphan rule to the same candidate set the real one would collect.
const messageAttachmentLinks = new Map<string, string[]>();
const crudLog: {
  reads: string[];
  updates: Array<{ messageId: string; content: string }>;
  deletes: string[];
  retained: Array<{ messageId: string; ids: readonly string[] }>;
} = { reads: [], updates: [], deletes: [], retained: [] };
function resetCrudLog(): void {
  crudLog.reads.length = 0;
  crudLog.updates.length = 0;
  crudLog.deletes.length = 0;
  crudLog.retained.length = 0;
  messageAttachmentLinks.clear();
  collectedAttachmentIds.clear();
  getMessageByIdImpl = () => null;
}

// Scope persistence doubles to scripted turns so the integration suites use SQLite.
function useScriptedPersistence() {
  beforeEach(() => {
    spyOn(
      realAttachmentsStore,
      "resolveAttachmentsForPersist",
    ).mockImplementation((ids: string[]) =>
      ids
        .filter(
          (id) =>
            id.startsWith("att-frame-") && !collectedAttachmentIds.has(id),
        )
        .map((id) => ({
          id,
          filename: `${id}.png`,
          mimeType: "image/png",
          data: "ZnJhbWU=",
        })),
    );
    spyOn(realConversationCrud, "getMessageById").mockImplementation(
      (messageId: string, conversationId?: string) => {
        crudLog.reads.push(messageId);
        return getMessageByIdImpl(messageId, conversationId);
      },
    );
    spyOn(realConversationCrud, "updateMessageContent").mockImplementation(
      (messageId: string, content: string) => {
        crudLog.updates.push({ messageId, content });
      },
    );
    spyOn(realConversationCrud, "deleteMessageById").mockImplementation(
      (
        messageId: string,
        options?: { retainAttachmentIds?: readonly string[] },
      ) => {
        crudLog.deletes.push(messageId);
        const retained = options?.retainAttachmentIds ?? [];
        crudLog.retained.push({ messageId, ids: retained });
        // Mirrors the real cleanup: the row's own attachment links are the
        // candidate set, and a candidate nothing else references is collected
        // unless the caller retained it. Every id here is referenced by this one
        // row, which is the case the rollback path is about.
        for (const id of messageAttachmentLinks.get(messageId) ?? []) {
          if (!retained.includes(id)) {
            collectedAttachmentIds.add(id);
          }
        }
        messageAttachmentLinks.delete(messageId);
        return { segmentIds: [], deletedSummaryIds: [] };
      },
    );
    // The echo path advances the snapshot anchor for a real-user turn; the
    // fake conversation has no row in SQLite, so stub the write out.
    spyOn(
      realConversationCrud,
      "recordConversationPersistedSeq",
    ).mockImplementation(() => {});
  });
  afterEach(() => {
    mock.restore();
  });
}

// `resolveProcessingWaitMs` reads `workspaceGit.turnCommitMaxWaitMs`; seed it
// so the wait-budget assertions below get a fixed, known value.
setConfig("workspaceGit", { turnCommitMaxWaitMs: 100 });

// ---------------------------------------------------------------------------
// Fake conversation
// ---------------------------------------------------------------------------

interface WaitForIdleCall {
  timeoutMs: number;
  signal?: AbortSignal;
}

type RunOptions = NonNullable<Parameters<Conversation["runAgentLoop"]>[2]>;

interface FakeConversation {
  currentTurnSourceActorPrincipalId?: string;
  allowedToolNames?: Set<string>;
  conversationId: string;
  /** Per-conversation profile pin an escalated leg follows; absent = none. */
  inferenceProfile?: string | null;
  inferenceProfileExpiresAt?: number | null;
  callSessionId: string | undefined;
  forcePromptSideEffects: boolean;
  currentRequestId: string | undefined;
  isProcessing: () => boolean;
  hasQueuedMessages?: () => boolean;
  waitForIdle: (options: WaitForIdleCall) => Promise<boolean>;
  setAssistantId: (id: string) => void;
  setTrustContext: (ctx: unknown) => void;
  setCommandIntent: (intent: unknown) => void;
  setTurnChannelContext: (ctx: unknown) => void;
  setTurnInterfaceContext: (ctx: unknown) => void;
  setChannelCapabilities: (caps: unknown) => void;
  setVoiceCallControlPrompt: (prompt: string | null) => void;
  persistUserMessage: (opts: {
    content: string;
    requestId: string;
    metadata?: Record<string, unknown>;
    attachments?: Array<Record<string, unknown>>;
  }) => Promise<{ id: string }>;
  workingDir: string;
  addEventObserver: Conversation["addEventObserver"];
  handleConfirmationResponse: (
    requestId: string,
    decision: string,
    opts?: { decisionContext?: string },
  ) => void;
  runAgentLoop: Conversation["runAgentLoop"];
  warmPromptCache: (options?: Record<string, unknown>) => Promise<void>;
  getMessages: () => Array<{ role: string; content: unknown[] }>;
  abort: (reason?: unknown) => void;
  loadFromDb: () => Promise<void>;
  toolsDisabledDepth: number;
}

function makeFakeConversation(opts: {
  processing: boolean;
  waitForIdle?: (options: WaitForIdleCall) => Promise<boolean>;
  runAgentLoop?: () => Promise<void>;
  events?: string[];
  /** Mirrors `Conversation.hasQueuedMessages`; undefined models an empty queue. */
  hasQueuedMessages?: () => boolean;
  /** Runs before each persist resolves; throw to script a persist failure. */
  onPersist?: (attempt: number) => void;
  /** Workspace root; pass empty to model a missing boundary. */
  workingDir?: string;
  /** In-memory history the profile pin reads; undefined models a text-only call. */
  messages?: Array<{ role: string; content: unknown[] }>;
  /** Per-conversation profile pin; undefined models an unpinned conversation. */
  inferenceProfile?: string;
  /** Expiry of that pin; a past stamp models a lapsed session pin. */
  inferenceProfileExpiresAt?: number;
}) {
  const waitForIdleCalls: WaitForIdleCall[] = [];
  const confirmationDecisions: Array<{ requestId: string; decision: string }> =
    [];
  let clientCallback:
    | Parameters<Conversation["addEventObserver"]>[0]
    | undefined;
  let persistCount = 0;
  let lastPersistOpts:
    | {
        content: string;
        requestId: string;
        metadata?: Record<string, unknown>;
        attachments?: Array<Record<string, unknown>>;
      }
    | undefined;
  const conversation: FakeConversation = {
    conversationId: "conv-voice-bridge-test",
    ...(opts.inferenceProfile !== undefined
      ? { inferenceProfile: opts.inferenceProfile }
      : {}),
    ...(opts.inferenceProfileExpiresAt !== undefined
      ? { inferenceProfileExpiresAt: opts.inferenceProfileExpiresAt }
      : {}),
    // The workspace boundary the reach check compares paths against. A real
    // conversation always has one; without it the approval gate fails closed.
    workingDir: opts.workingDir ?? "/tmp/workspace-voice-bridge-test",
    callSessionId: undefined,
    forcePromptSideEffects: false,
    currentRequestId: undefined,
    isProcessing: () => opts.processing,
    hasQueuedMessages: opts.hasQueuedMessages,
    waitForIdle: (options) => {
      waitForIdleCalls.push(options);
      if (!opts.waitForIdle) {
        throw new Error("waitForIdle not scripted for this test");
      }
      return opts.waitForIdle(options);
    },
    setAssistantId: () => {},
    setTrustContext: () => {},
    setCommandIntent: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    setChannelCapabilities: () => {},
    setVoiceCallControlPrompt: () => {},
    persistUserMessage: async (persistOpts) => {
      persistCount += 1;
      lastPersistOpts = persistOpts;
      // The link rows the real persist writes, which is what makes an
      // attachment a cleanup candidate when this message is deleted.
      if (persistOpts.attachments && persistOpts.attachments.length > 0) {
        messageAttachmentLinks.set(
          `msg-${persistCount}`,
          persistOpts.attachments.flatMap((a) =>
            typeof a.id === "string" ? [a.id] : [],
          ),
        );
      }
      // Recorded before `onPersist` so scripted persist FAILURES also
      // appear in the event stream — ordering tests need the losing
      // attempt visible.
      opts.events?.push("persist");
      opts.onPersist?.(persistCount);
      return { id: `msg-${persistCount}` };
    },
    // The install / reset pair marks a turn taking ownership of the
    // conversation (observer registered) vs a turn's cleanup releasing it
    // (the returned disposer invoked).
    addEventObserver: (observer) => {
      opts.events?.push("client:install");
      clientCallback = observer;
      return () => {
        opts.events?.push("client:reset");
      };
    },
    handleConfirmationResponse: (requestId, decision) => {
      confirmationDecisions.push({ requestId, decision });
    },
    runAgentLoop: () => (opts.runAgentLoop ?? (async () => {}))(),
    warmPromptCache: async () => {},
    getMessages: () => opts.messages ?? [],
    abort: () => {},
    loadFromDb: async () => {
      opts.events?.push("loadFromDb");
    },
    toolsDisabledDepth: 0,
  };
  return {
    conversation,
    waitForIdleCalls,
    confirmationDecisions,
    /** Deliver an event the way the conversation would, to the installed observer. */
    emitToClient: async (msg: AssistantEvent) => {
      await clientCallback?.(msg);
    },
    persistCount: () => persistCount,
    lastPersistOpts: () => lastPersistOpts,
    setProcessingFlag: (value: boolean) => {
      opts.processing = value;
    },
  };
}

/**
 * The full set of per-turn conversation values the bridge snapshots and
 * restores when it loses the persist race (see `restoreTurnState` in
 * voice-session-bridge.ts).
 */
interface FakeTurnState {
  assistantId: string | undefined;
  callSessionId: string | undefined;
  trustContext: unknown;
  actorPrincipalId: string | undefined;
  commandIntent: unknown;
  turnChannelContext: unknown;
  turnInterfaceContext: unknown;
  channelCapabilities: unknown;
  voiceCallControlPrompt: string | undefined;
  forcePromptSideEffects: boolean;
}

/**
 * Wire stateful setters/getters onto a fake conversation, mirroring the real
 * Conversation's field semantics (a null setter argument clears the field to
 * undefined; turn contexts store null as-is), so the bridge's
 * snapshot/restore logic reads and writes live values. Returns a reader for
 * the conversation's current turn state.
 */
function wireTurnState(
  fake: FakeConversation,
  initial: Partial<FakeTurnState>,
): () => FakeTurnState {
  const conv: FakeConversation & {
    assistantId?: string;
    trustContext?: unknown;
    currentTurnSourceActorPrincipalId?: string;
    currentTurnActorStampGeneration?: number;
    commandIntent?: unknown;
    channelCapabilities?: unknown;
    voiceCallControlPrompt?: string;
    getTurnChannelContext?: () => unknown;
    getTurnInterfaceContext?: () => unknown;
  } = fake;
  conv.assistantId = initial.assistantId;
  conv.callSessionId = initial.callSessionId;
  conv.trustContext = initial.trustContext;
  // The real Conversation counts every write to the actor stamp behind an
  // accessor (see `currentTurnActorStampGeneration`), which is what lets a
  // turn tell its own stamp from a concurrent writer's. The fake counts them
  // the same way, so the bridge's check is exercised here rather than being
  // trivially true against a plain property.
  let actorPrincipal = initial.actorPrincipalId;
  conv.currentTurnActorStampGeneration = 0;
  Object.defineProperty(conv, "currentTurnSourceActorPrincipalId", {
    configurable: true,
    get: () => actorPrincipal,
    set: (value: string | undefined) => {
      actorPrincipal = value;
      conv.currentTurnActorStampGeneration =
        (conv.currentTurnActorStampGeneration ?? 0) + 1;
    },
  });
  conv.commandIntent = initial.commandIntent;
  conv.channelCapabilities = initial.channelCapabilities;
  conv.voiceCallControlPrompt = initial.voiceCallControlPrompt;
  conv.forcePromptSideEffects = initial.forcePromptSideEffects ?? false;
  let turnChannelContext: unknown = initial.turnChannelContext ?? null;
  let turnInterfaceContext: unknown = initial.turnInterfaceContext ?? null;
  conv.setAssistantId = (id: string | null) => {
    conv.assistantId = id ?? undefined;
  };
  conv.setTrustContext = (ctx: unknown) => {
    conv.trustContext = ctx ?? undefined;
  };
  conv.setCommandIntent = (intent: unknown) => {
    conv.commandIntent = intent ?? undefined;
  };
  conv.setChannelCapabilities = (caps: unknown) => {
    conv.channelCapabilities = caps ?? undefined;
  };
  conv.setVoiceCallControlPrompt = (prompt: string | null) => {
    conv.voiceCallControlPrompt = prompt ?? undefined;
  };
  conv.setTurnChannelContext = (ctx: unknown) => {
    turnChannelContext = ctx;
  };
  conv.setTurnInterfaceContext = (ctx: unknown) => {
    turnInterfaceContext = ctx;
  };
  conv.getTurnChannelContext = () => turnChannelContext;
  conv.getTurnInterfaceContext = () => turnInterfaceContext;
  return () => ({
    assistantId: conv.assistantId,
    callSessionId: conv.callSessionId,
    trustContext: conv.trustContext,
    actorPrincipalId: conv.currentTurnSourceActorPrincipalId,
    commandIntent: conv.commandIntent,
    turnChannelContext,
    turnInterfaceContext,
    channelCapabilities: conv.channelCapabilities,
    voiceCallControlPrompt: conv.voiceCallControlPrompt,
    forcePromptSideEffects: conv.forcePromptSideEffects,
  });
}

/**
 * Winner-like per-turn state: the values a concurrent turn (e.g. a drained
 * text turn from an iMessage channel) would have installed before this voice
 * turn's persist lost the race to it.
 */
function makeWinnerState(): FakeTurnState {
  return {
    assistantId: "assistant-winner",
    callSessionId: "session-winner",
    trustContext: { sourceChannel: "imessage", trustClass: "trusted_contact" },
    actorPrincipalId: "principal-winner",
    commandIntent: undefined,
    turnChannelContext: {
      userMessageChannel: "imessage",
      assistantMessageChannel: "imessage",
    },
    turnInterfaceContext: {
      userMessageInterface: "channel",
      assistantMessageInterface: "channel",
    },
    channelCapabilities: { channel: "imessage", supportsDynamicUi: false },
    voiceCallControlPrompt: "winner control prompt",
    forcePromptSideEffects: false,
  };
}

function makeTurnOptions(signal?: AbortSignal, conversationId?: string) {
  return {
    conversationId: conversationId ?? "conv-voice-bridge-test",
    // The synthetic opener marker keeps the turn off the user-echo
    // broadcast path (no event-hub / persisted-seq side effects in tests).
    content: CALL_OPENING_MARKER,
    isInbound: true,
    signal,
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("startVoiceTurn escalation-continuation persistence", () => {
  useScriptedPersistence();
  test("persists the escalation-continuation prompt as a hidden row", async () => {
    // The continuation is a pure internal instruction — it must be persisted
    // `hidden` so `/messages` filters it out of the transcript after a reload,
    // not merely echo-suppressed live.
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;
    let runOptions: RunOptions | undefined;
    fake.conversation.runAgentLoop = async (...args) => {
      runOptions = args[2] ?? {};
    };

    await startVoiceTurn({
      ...makeTurnOptions(),
      content: ESCALATION_CONTINUATION_CONTENT,
    });

    expect(fake.lastPersistOpts()?.content).toBe(
      ESCALATION_CONTINUATION_CONTENT,
    );
    expect(fake.lastPersistOpts()?.metadata).toEqual({
      voiceSessionTurn: true,
      scripted: true,
      hidden: true,
      messageKind: VOICE_ESCALATION_CONTINUATION_MESSAGE_KIND,
    });
    expect(runOptions?.messageKind).toBe(
      VOICE_ESCALATION_CONTINUATION_MESSAGE_KIND,
    );
  });

  test("the opener prompt is persisted un-hidden (unchanged)", async () => {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn(makeTurnOptions()); // content: CALL_OPENING_MARKER

    // Visible AND scripted: the opener is shown, but the assistant wrote it,
    // so it is not the user taking a turn.
    expect(fake.lastPersistOpts()?.metadata).toEqual({
      voiceSessionTurn: true,
      scripted: true,
    });
  });

  test("a live-voice turn persists its session attribution under metadata.client", async () => {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn({
      ...makeTurnOptions(),
      voiceTelemetry: { sessionId: "session-123", client: "ios" },
    });

    // `turn-events-store` projects `$.client` onto `TurnTelemetryEvent.client`,
    // so this bag is what makes a voice turn countable per client and joinable
    // to its session's funnel rows. The cloud goes in `os`, the same key
    // the HTTP send path fills, so voice turns sit in the column existing turn
    // analytics already read.
    expect(fake.lastPersistOpts()?.metadata).toEqual({
      voiceSessionTurn: true,
      scripted: true,
      client: {
        voice: true,
        voice_session_id: "session-123",
        os: "ios",
      },
    });
  });

  test("omits the client key when the session reported no originating client", async () => {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn({
      ...makeTurnOptions(),
      voiceTelemetry: { sessionId: "session-123" },
    });

    expect(fake.lastPersistOpts()?.metadata).toEqual({
      voiceSessionTurn: true,
      scripted: true,
      client: { voice: true, voice_session_id: "session-123" },
    });
  });

  test("a turn the user really spoke is left unmarked, not marked false", async () => {
    // Absent means UNKNOWN and falls through to the legacy classifier, which
    // is the safe answer here. Stamping `false` would assert this turn was
    // typed by the user, and a wrong `false` is trusted downstream.
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn({
      ...makeTurnOptions(),
      content: "what is on my calendar",
    });

    expect(fake.lastPersistOpts()?.metadata).not.toHaveProperty("scripted");
  });

  test("scripted is not derived from hidden", async () => {
    // The two answer different questions, and the opener is the case that
    // separates them: shown to the user, written by the assistant. Deriving
    // one from the other lets every visible-but-scripted turn count as
    // activation, which is the largest single source of funnel inflation.
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn(makeTurnOptions()); // content: CALL_OPENING_MARKER

    const metadata = fake.lastPersistOpts()?.metadata;
    expect(metadata?.scripted).toBe(true);
    expect(metadata).not.toHaveProperty("hidden");
  });

  test("a phone turn carries no client bag", async () => {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn(makeTurnOptions());

    // Only live-voice sessions pass `voiceTelemetry`; a phone call has no
    // live-voice session id to attribute a turn to.
    expect(fake.lastPersistOpts()?.metadata).not.toHaveProperty("client");
  });
});

describe("startVoiceTurn camera-frame attachments", () => {
  useScriptedPersistence();
  test("hydrates parked ids onto the turn's own user message", async () => {
    // The live-voice session parks an ambient camera frame and hands the id
    // over; the row it lands on is the one carrying the user's words, so the
    // picture and the sentence about it are one message.
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn({
      ...makeTurnOptions(),
      content: "what is this",
      attachments: ["att-frame-1"],
    });

    expect(fake.lastPersistOpts()?.attachments).toEqual([
      {
        id: "att-frame-1",
        filename: "att-frame-1.png",
        mimeType: "image/png",
        data: "ZnJhbWU=",
      },
    ]);
    // `UserMessageAttachment` carries no metadata of its own, so which of a
    // row's attachments were ambient frames is recorded on the message.
    expect(fake.lastPersistOpts()?.metadata).toMatchObject({
      voiceSessionTurn: true,
      sightFrameAttachmentIds: ["att-frame-1"],
    });
  });

  test("an id that resolves to nothing costs the caller no turn", async () => {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn({
      ...makeTurnOptions(),
      content: "what is this",
      attachments: ["att-missing"],
    });

    expect(fake.persistCount()).toBe(1);
    expect(fake.lastPersistOpts()).not.toHaveProperty("attachments");
    expect(fake.lastPersistOpts()?.metadata).not.toHaveProperty(
      "sightFrameAttachmentIds",
    );
  });

  test("a discarded turn leaves its camera frame attachable again", async () => {
    // The hold verdict rolls the speculative turn back and the session parks
    // the id again for the replay. The rollback deletes the row, and the row
    // was the attachment's only reference, so without the retention the
    // cleanup takes the frame with it and the replayed utterance speaks
    // without the picture the user is holding up, with nothing said.
    resetCrudLog();
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    const handle = await startVoiceTurn({
      ...makeTurnOptions(),
      content: "what is this",
      attachments: ["att-frame-1"],
    });
    expect(fake.lastPersistOpts()?.attachments).toHaveLength(1);

    await handle.discard?.();

    // The replay: the same parked id, and the row it lands on still carries
    // the frame.
    await startVoiceTurn({
      ...makeTurnOptions(),
      content: "what is this",
      attachments: ["att-frame-1"],
    });

    expect(fake.lastPersistOpts()?.attachments).toEqual([
      {
        id: "att-frame-1",
        filename: "att-frame-1.png",
        mimeType: "image/png",
        data: "ZnJhbWU=",
      },
    ]);
    expect(fake.lastPersistOpts()?.metadata).toMatchObject({
      sightFrameAttachmentIds: ["att-frame-1"],
    });
    // The rollback asked for exactly the ids its own row linked.
    expect(crudLog.retained).toEqual([
      { messageId: "msg-1", ids: ["att-frame-1"] },
    ]);
  });

  test("a discard with no parked frame retains nothing", async () => {
    resetCrudLog();
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    const handle = await startVoiceTurn({
      ...makeTurnOptions(),
      content: "what is this",
    });
    await handle.discard?.();

    expect(crudLog.deletes).toEqual(["msg-1"]);
    expect(crudLog.retained).toEqual([{ messageId: "msg-1", ids: [] }]);
  });

  test("a turn with no parked frame persists exactly as before", async () => {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;

    await startVoiceTurn({ ...makeTurnOptions(), content: "what is this" });

    expect(fake.lastPersistOpts()).not.toHaveProperty("attachments");
    expect(fake.lastPersistOpts()?.metadata).toEqual({
      voiceSessionTurn: true,
    });
  });

  describe("startVoiceTurn hiddenSyntheticPrompt", () => {
    test("task announcements retain metadata and cron attribution without a user echo", async () => {
      const fake = makeFakeConversation({ processing: false });
      fakeConversation = fake.conversation;
      const loopOptions: unknown[] = [];
      fake.conversation.runAgentLoop = async (...args) => {
        loopOptions.push(args[2]);
      };
      const metadata = {
        subagentNotification: {
          subagentId: "task-1",
          label: "Compare options",
          status: "completed",
        },
      };
      const echoes = await collectUserMessageEchoes(async () => {
        await startVoiceTurn({
          ...makeTurnOptions(),
          content: "Comparison completed",
          hiddenSyntheticPrompt: true,
          subagentNotification: {
            taskId: "task-1",
            message: "Comparison completed",
            metadata,
            cronRunId: "run-123",
          },
        });
      });
      expect(fake.lastPersistOpts()?.metadata).toMatchObject({
        ...metadata,
        hidden: true,
        scripted: true,
        voiceSessionTurn: true,
      });
      expect(loopOptions).toEqual([
        expect.objectContaining({ cronRunId: "run-123" }),
      ]);
      expect(echoes).toEqual([]);
    });
    // A caller whose internal instruction is composed per call carries no
    // sentinel for the content comparisons to recognize, so it declares itself.
    const SYNTHETIC_CONTENT =
      "(the background task finished — announce the result)";

    /** The `user_message_echo` events `turn` publishes to hub subscribers. */
    async function collectUserMessageEchoes(
      turn: () => Promise<unknown>,
    ): Promise<Array<{ type: string }>> {
      const published: Array<{ type: string }> = [];
      const subscription = assistantEventHub.subscribe({
        type: "process",
        filter: { conversationId: "conv-voice-bridge-test" },
        callback: (event) => {
          published.push(event.message);
        },
      });
      try {
        await turn();
      } finally {
        subscription.dispose();
      }
      return published.filter((msg) => msg.type === "user_message_echo");
    }

    test("a declared prompt persists hidden and suppresses its echo", async () => {
      const fake = makeFakeConversation({ processing: false });
      fakeConversation = fake.conversation;

      const echoes = await collectUserMessageEchoes(() =>
        startVoiceTurn({
          ...makeTurnOptions(),
          content: SYNTHETIC_CONTENT,
          hiddenSyntheticPrompt: true,
        }),
      );

      expect(fake.lastPersistOpts()?.content).toBe(SYNTHETIC_CONTENT);
      expect(fake.lastPersistOpts()?.metadata).toEqual({
        voiceSessionTurn: true,
        scripted: true,
        hidden: true,
      });
      expect(echoes).toHaveLength(0);
    });

    test("the same content without the flag stays a plain user turn", async () => {
      const fake = makeFakeConversation({ processing: false });
      fakeConversation = fake.conversation;

      const echoes = await collectUserMessageEchoes(() =>
        startVoiceTurn({
          ...makeTurnOptions(),
          content: SYNTHETIC_CONTENT,
        }),
      );

      expect(fake.lastPersistOpts()?.metadata).toEqual({
        voiceSessionTurn: true,
      });
      expect(echoes).toEqual([
        expect.objectContaining({ text: SYNTHETIC_CONTENT }),
      ]);
    });
  });

  // The turn installs its resolved control prompt, then cleanup resets it to
  // null, so capture every applied value and read the installed (non-null) one.
  function captureInstalledPrompt(): () => string | undefined {
    const fake = makeFakeConversation({ processing: false });
    fakeConversation = fake.conversation;
    const applied: Array<string | null> = [];
    fake.conversation.setVoiceCallControlPrompt = (prompt) => {
      applied.push(prompt);
    };
    return () => applied.find((p): p is string => typeof p === "string");
  }

  describe("startVoiceTurn triage-and-escalate control prompt", () => {
    // Live-voice supplies its own voiceControlPrompt, bypassing
    // buildVoiceCallControlPrompt where the routing-leg rule is normally injected.
    // The rule must still be appended, or the front-door model never learns the
    // verdict protocol and can't hold or hand off.
    const LIVE_VOICE_PROMPT = "You are speaking in a local live voice session.";

    test("appends the front-door decision rule to a caller-supplied prompt", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        voiceControlPrompt: LIVE_VOICE_PROMPT,
        routingLeg: "front-door",
      });
      expect(installed()).toContain(LIVE_VOICE_PROMPT);
      expect(installed()).toContain(frontDoorDecisionRule());
    });

    test("a speculative front-door leg's rule includes the hold branch", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        voiceControlPrompt: LIVE_VOICE_PROMPT,
        routingLeg: "front-door",
        unifiedVerdict: true,
      });
      expect(installed()).toContain(
        frontDoorDecisionRule({ includeHold: true }),
      );
    });

    test("a hidden look follow-up routes the original request", async () => {
      const installed = captureInstalledPrompt();
      const callerUtterance = "Show me where to add a new page.";
      const content = "(fresh view taken; answer from it now)";
      await startVoiceTurn({
        ...makeTurnOptions(),
        content,
        routingUtterance: callerUtterance,
        hiddenSyntheticPrompt: true,
        voiceControlPrompt: LIVE_VOICE_PROMPT,
        routingLeg: "front-door",
      });
      expect(installed()).toContain(frontDoorDecisionRule({ callerUtterance }));
      expect(installed()).not.toContain(JSON.stringify(content));
    });

    test("appends the escalated continuation rule to a caller-supplied prompt", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        voiceControlPrompt: LIVE_VOICE_PROMPT,
        routingLeg: "escalated",
      });
      expect(installed()).toContain(LIVE_VOICE_PROMPT);
      expect(installed()).toContain(escalatedContinuationRule());
    });

    test("a direct escalated turn keeps the caller-supplied resume prompt verbatim", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        voiceControlPrompt: LIVE_VOICE_PROMPT,
        routingLeg: "escalated",
        directEscalated: true,
      });
      expect(installed()).toBe(LIVE_VOICE_PROMPT);
    });

    test("the auto-built phone prompt carries the front-door rule anchored to the caller's words", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        content: "what time is it",
        routingLeg: "front-door",
      });
      expect(installed()).toContain("<voice_call_control>");
      expect(installed()).toContain(
        `13. ${frontDoorDecisionRule({ callerUtterance: "what time is it" })}`,
      );
    });

    test("a phone sentinel anchors the front-door rule on its persisted form", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      expect(installed()).toContain(
        frontDoorDecisionRule({
          callerUtterance: "(call connected — deliver opening greeting)",
        }),
      );
      expect(installed()).not.toContain(JSON.stringify(CALL_OPENING_MARKER));
    });

    test("the auto-built phone prompt carries the escalated continuation rule", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        routingLeg: "escalated",
        spokenEscalationBridge: "One moment.",
      });
      expect(installed()).toContain(
        `13. ${escalatedContinuationRule("One moment.")}`,
      );
    });

    test("leaves a caller-supplied prompt verbatim when no routing leg is set", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({
        ...makeTurnOptions(),
        voiceControlPrompt: LIVE_VOICE_PROMPT,
      });
      expect(installed()).toBe(LIVE_VOICE_PROMPT);
    });
  });

  describe("default call protocol numbered rules", () => {
    // With no caller-supplied voiceControlPrompt the bridge builds the numbered
    // CALL PROTOCOL RULES itself. Pin the speak-the-caller's-language rule and
    // keep the numbering gapless so no rule silently shadows another.
    test("teaches speaking the caller's language as its own numbered rule", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn(makeTurnOptions());
      expect(installed()).toContain(
        "11. Speak the caller's language: reply in the language of the caller's most recent actual speech, and follow them if they switch languages mid-call. Synthetic user turns (parenthetical markers like the call-connected and verification-completed notices) are not caller speech and never set the language. Before the caller has spoken, such as on the opening greeting turn, use the language the Task context implies, if any; otherwise default to English.",
      );
    });

    test("the language rule excludes synthetic turns and covers pre-speech turns", async () => {
      // Outbound calls open with the English "(call connected ...)" sentinel as
      // the latest user-role turn, and the verification-complete sentinel does
      // the same mid-call. Neither is caller speech, so neither may pull a
      // Spanish or Japanese Task into an English opener.
      const installed = captureInstalledPrompt();
      await startVoiceTurn(makeTurnOptions());
      const prompt = installed()!;
      expect(prompt).toContain("most recent actual speech");
      expect(prompt).toContain("not caller speech and never set the language");
      expect(prompt).toContain(
        "use the language the Task context implies, if any; otherwise default to English",
      );
    });

    test("a monolingual listening language becomes the pre-speech fallback", () => {
      // An assistant pinned to services.stt.language = "es" on a provider that
      // honors the pin (deepgram) is already transcribing Spanish, so
      // the opener must not default to English. The default test config runs
      // the auto-detect branch ("multi"), so the pinned branch is covered at
      // the fragment level.
      expect(preSpeechLanguageRuleFragment("es", "deepgram")).toContain(
        'configured listening language ("es")',
      );
      for (const autoDetect of ["multi", "", "  ", undefined]) {
        expect(preSpeechLanguageRuleFragment(autoDetect, "deepgram")).toBe(
          "use the language the Task context implies, if any; otherwise default to English",
        );
      }
    });

    test("the pre-speech pin reads the telephony role, not the global provider", async () => {
      // Whisper ignores services.stt.language, so reading the global provider
      // drops the pin and opens in English. The caller is transcribed by the
      // telephony role's deepgram, which is listening in Spanish.
      setConfig("services", {
        stt: {
          provider: "openai-whisper",
          language: "es",
          roles: { telephony: { provider: "deepgram" } },
        },
      });
      try {
        const installed = captureInstalledPrompt();
        await startVoiceTurn(makeTurnOptions());
        expect(installed()).toContain('configured listening language ("es")');
      } finally {
        setConfig("services", {});
      }
    });

    test("a language pin on an auto-detecting provider keeps the English fallback", () => {
      // google-gemini and openai-whisper ignore services.stt.language entirely
      // (languageSelection: "auto"), so a persisted "es" pin must not force a
      // Spanish greeting the transcriber will not honor.
      for (const provider of ["google-gemini", "openai-whisper", undefined]) {
        expect(preSpeechLanguageRuleFragment("es", provider)).toBe(
          "use the language the Task context implies, if any; otherwise default to English",
        );
      }
    });

    test("rule numbers stay sequential from 0, including the routing rule", async () => {
      const installed = captureInstalledPrompt();
      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "escalated" });
      const numbers = [...installed()!.matchAll(/^(\d+)\. /gm)].map((match) =>
        Number(match[1]),
      );
      expect(numbers.length).toBeGreaterThan(12);
      expect(numbers).toEqual(numbers.map((_, index) => index));
    });
  });

  describe("startVoiceTurn channel capabilities", () => {
    // Whether a call can show a surface is a property of its channel, not of
    // calls in general, so the bridge applies no voice-specific override: a
    // phone call has no screen and resolves false on its own, while a live-voice
    // call is a screen the user is holding and resolves true.

    // The turn installs its capabilities, then cleanup resets them to null — so
    // capture every applied value and read the installed (non-null) one.
    function captureInstalledCapabilities(): () =>
      | Record<string, unknown>
      | undefined {
      const fake = makeFakeConversation({ processing: false });
      fakeConversation = fake.conversation;
      const applied: unknown[] = [];
      fake.conversation.setChannelCapabilities = (caps) => {
        applied.push(caps);
      };
      return () =>
        applied.find(
          (caps): caps is Record<string, unknown> =>
            caps != null && typeof caps === "object",
        );
    }

    test("a cadet/macos (live-voice) turn keeps its channel's dynamic UI", async () => {
      const installed = captureInstalledCapabilities();
      await startVoiceTurn({
        ...makeTurnOptions(),
        userMessageChannel: "cadet",
        userMessageInterface: "macos",
      });
      const caps = installed();
      expect(caps?.supportsDynamicUi).toBe(true);
      // Nothing else about the channel is rewritten either.
      expect(caps?.dashboardCapable).toBe(true);
      expect(caps?.supportsVoiceInput).toBe(true);
      expect(caps?.clientOS).toBe("macos");
    });

    // The case the removed override existed for, still covered: a phone call has
    // no screen to show a surface on, and says so through its channel.
    test("phone defaults yield supportsDynamicUi false", async () => {
      const installed = captureInstalledCapabilities();
      await startVoiceTurn(makeTurnOptions());
      const caps = installed();
      expect(caps?.channel).toBe("phone");
      expect(caps?.supportsDynamicUi).toBe(false);
    });
  });

  describe("startVoiceTurn guardian approvals", () => {
    function confirmationRequest(
      toolName: string,
      executionTarget?: "sandbox" | "host",
      input: Record<string, unknown> = {},
    ): Extract<AssistantEvent, { type: "confirmation_request" }> {
      return {
        type: "confirmation_request",
        requestId: "req-1",
        toolName,
        input,
        riskLevel: "medium",
        allowlistOptions: [],
        scopeOptions: [],
        ...(executionTarget !== undefined ? { executionTarget } : {}),
      };
    }

    async function runVoiceTurn(
      overrides: Partial<VoiceTurnOptions>,
      conversationOpts: { workingDir?: string } = {},
    ) {
      const fake = makeFakeConversation({
        processing: false,
        ...conversationOpts,
      });
      fakeConversation = fake.conversation;
      const pendingAnnounced: string[] = [];
      await startVoiceTurn({
        ...makeTurnOptions(),
        trustContext: { trustClass: "guardian", sourceChannel: "phone" },
        onApprovalPending: (requestId: string) => {
          pendingAnnounced.push(requestId);
        },
        ...overrides,
      });
      return { ...fake, pendingAnnounced };
    }

    // A live-voice call has a screen, so a tool that reaches the workspace or
    // the host is put to the user rather than decided for them. This is the hole
    // it closes: a guardian call used to allow every confirmation outright.
    test("leaves a sensitive tool pending for the user to answer", async () => {
      const fake = await runVoiceTurn({
        userMessageChannel: "cadet",
        userMessageInterface: "macos",
      });

      await fake.emitToClient(confirmationRequest("bash", "host"));

      expect(fake.confirmationDecisions).toEqual([]);
      // The card renders in the app, and the call covers the app, so a pending
      // decision has to be announced or the turn just goes quiet.
      expect(fake.pendingAnnounced).toEqual(["req-1"]);
    });

    // The tools that read or render were never the reason approval exists, and
    // gating them would interrupt the conversation constantly.
    test("still allows a tool with no sensitive reach", async () => {
      const fake = await runVoiceTurn({
        userMessageChannel: "cadet",
        userMessageInterface: "macos",
      });

      await fake.emitToClient(confirmationRequest("ui_show", "sandbox"));

      expect(fake.confirmationDecisions).toEqual([
        { requestId: "req-1", decision: "allow" },
      ]);
      // Nothing is waiting, so nothing interrupts the call.
      expect(fake.pendingAnnounced).toEqual([]);
    });

    // There is no screen on a phone call, so a prompt there is a question nobody
    // can answer.
    test("a phone call keeps allowing sensitive tools outright", async () => {
      const fake = await runVoiceTurn({ userMessageChannel: "phone" });

      await fake.emitToClient(confirmationRequest("bash", "host"));

      expect(fake.confirmationDecisions).toEqual([
        { requestId: "req-1", decision: "allow" },
      ]);
    });

    // The escape this gate exists to catch: a *sandbox* file tool pointed
    // outside the workspace reaches the host filesystem on a non-containerized
    // install. The reach check can only see that when it is given the workspace
    // boundary; without it this read of a host file classifies as `none` and
    // lands on the auto-allow.
    test("an out-of-workspace path prompts even on a sandbox target", async () => {
      const fake = await runVoiceTurn(
        { userMessageChannel: "cadet", userMessageInterface: "macos" },
        { workingDir: "/tmp/workspace-voice-bridge-test" },
      );

      await fake.emitToClient(
        confirmationRequest("file_read", "sandbox", { path: "/etc/hosts" }),
      );

      expect(fake.confirmationDecisions).toEqual([]);
    });

    // A path inside the workspace is the ordinary case, and gating it would
    // interrupt the conversation for every file the assistant touches.
    test("an in-workspace read is still allowed outright", async () => {
      const fake = await runVoiceTurn(
        { userMessageChannel: "cadet", userMessageInterface: "macos" },
        { workingDir: "/tmp/workspace-voice-bridge-test" },
      );

      await fake.emitToClient(
        confirmationRequest("file_read", "sandbox", {
          path: "/tmp/workspace-voice-bridge-test/notes.md",
        }),
      );

      expect(fake.confirmationDecisions).toEqual([
        { requestId: "req-1", decision: "allow" },
      ]);
    });

    // With no boundary there is no way to tell an ordinary write from an escape,
    // and the safe reading of "cannot tell" is "ask".
    test("a missing workspace boundary fails closed", async () => {
      const fake = await runVoiceTurn(
        { userMessageChannel: "cadet", userMessageInterface: "macos" },
        { workingDir: "" },
      );

      await fake.emitToClient(confirmationRequest("ui_show", "sandbox"));

      expect(fake.confirmationDecisions).toEqual([]);
    });

    // Requests from the proxy and network prompters carry no target. Unknown
    // reads as the more consequential of the two: a prompt the user did not need
    // costs less than an unreviewed action on their machine.
    test("prompts when the execution target is unknown", async () => {
      const fake = await runVoiceTurn({
        userMessageChannel: "cadet",
        userMessageInterface: "macos",
      });

      await fake.emitToClient(confirmationRequest("bash"));

      expect(fake.confirmationDecisions).toEqual([]);
    });
  });

  describe("startVoiceTurn conversation-lock wait", () => {
    test("an idle conversation starts the turn without consulting waitForIdle", async () => {
      const fake = makeFakeConversation({ processing: false });
      fakeConversation = fake.conversation;

      const handle = await startVoiceTurn(makeTurnOptions());

      expect(handle.turnId).toBeString();
      expect(fake.waitForIdleCalls.length).toBe(0);
      expect(fake.persistCount()).toBe(1);
    });

    test("the turn starts on the same tick the prior turn releases the lock", async () => {
      let release!: (idle: boolean) => void;
      const fake = makeFakeConversation({
        processing: true,
        waitForIdle: () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      });
      fakeConversation = fake.conversation;

      const turnPromise = startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();
      expect(fake.persistCount()).toBe(0);

      // Release the lock, then flush ONLY microtasks — no timers. The old
      // 50 ms poll loop could not reach persistUserMessage this way.
      release(true);
      await flushMicrotasks();
      expect(fake.persistCount()).toBe(1);

      await turnPromise;
    });

    test("passes the full processing-wait budget and the abort signal to waitForIdle", async () => {
      const controller = new AbortController();
      const fake = makeFakeConversation({
        processing: true,
        waitForIdle: async () => true,
      });
      fakeConversation = fake.conversation;

      await startVoiceTurn(makeTurnOptions(controller.signal));

      expect(fake.waitForIdleCalls.length).toBe(1);
      // turnCommitMaxWaitMs (100, from the config mock) + abort watchdog +
      // 1000 ms margin — see resolveProcessingWaitMs.
      expect(fake.waitForIdleCalls[0]!.timeoutMs).toBe(
        100 + ABORT_WATCHDOG_MS + 1000,
      );
      expect(fake.waitForIdleCalls[0]!.signal).toBe(controller.signal);
    });

    test("a timed-out wait throws the exact already-processing error", async () => {
      const fake = makeFakeConversation({
        processing: true,
        waitForIdle: async () => false,
      });
      fakeConversation = fake.conversation;

      await expect(startVoiceTurn(makeTurnOptions())).rejects.toThrow(
        "Conversation is already processing a message",
      );
      expect(fake.persistCount()).toBe(0);
    });

    test("an abort mid-wait throws the exact turn-aborted error", async () => {
      const controller = new AbortController();
      const fake = makeFakeConversation({
        processing: true,
        waitForIdle: ({ signal }) =>
          new Promise<boolean>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
      });
      fakeConversation = fake.conversation;

      const turnPromise = startVoiceTurn(makeTurnOptions(controller.signal));
      // Let the turn reach the waitForIdle suspension point, then abort.
      await flushMicrotasks();
      controller.abort();
      await expect(turnPromise).rejects.toThrow(
        "Turn aborted while waiting for conversation",
      );
      expect(fake.persistCount()).toBe(0);
    });

    test("a signal aborted despite the lock releasing still throws the turn-aborted error", async () => {
      const controller = new AbortController();
      const fake = makeFakeConversation({
        processing: true,
        waitForIdle: async () => {
          // The lock released and the abort landed in the same window: the
          // bridge must still honor the abort rather than start the turn.
          controller.abort();
          return true;
        },
      });
      fakeConversation = fake.conversation;

      await expect(
        startVoiceTurn(makeTurnOptions(controller.signal)),
      ).rejects.toThrow("Turn aborted while waiting for conversation");
      expect(fake.persistCount()).toBe(0);
    });
  });

  describe("startVoiceTurn prior-turn teardown barrier", () => {
    test("the next turn waits for the prior turn's cleanup before installing its state", async () => {
      const events: string[] = [];
      let releaseAgentLoop!: () => void;
      const fake = makeFakeConversation({
        // The processing flag is already false — modeling the window after
        // `setProcessing(false)` fired the idle waiters but before the prior
        // turn's agent-loop continuation ran `finally { cleanup() }`.
        processing: false,
        events,
        runAgentLoop: () =>
          new Promise<void>((resolve) => {
            releaseAgentLoop = resolve;
          }),
      });
      fakeConversation = fake.conversation;

      // Turn 1 starts and suspends inside its agent loop.
      await startVoiceTurn(makeTurnOptions(undefined, "conv-teardown-order"));
      await flushMicrotasks();
      expect(events).toEqual(["persist", "client:install"]);

      // Turn 2 arrives during the teardown window: it must not persist or
      // install its event observer until turn 1's cleanup has run.
      const turn2 = startVoiceTurn(
        makeTurnOptions(undefined, "conv-teardown-order"),
      );
      await flushMicrotasks();
      expect(events).toEqual(["persist", "client:install"]);

      releaseAgentLoop();
      await flushMicrotasks();
      await turn2;
      // Turn 1's cleanup (client:reset) strictly precedes turn 2's persist
      // and install — the state clobber the barrier exists to prevent.
      expect(events).toEqual([
        "persist",
        "client:install",
        "client:reset",
        "persist",
        "client:install",
      ]);
    });

    test("a queued drain that retakes the lock after teardown is also waited out", async () => {
      let releaseAgentLoop!: () => void;
      const fake = makeFakeConversation({
        processing: false,
        runAgentLoop: () =>
          new Promise<void>((resolve) => {
            releaseAgentLoop = resolve;
          }),
        // The prior turn's queued-message drain holds the lock when turn 2
        // clears the teardown barrier; waitForIdle releases it.
        waitForIdle: async () => {
          fake.setProcessingFlag(false);
          return true;
        },
      });
      fakeConversation = fake.conversation;

      await startVoiceTurn(makeTurnOptions(undefined, "conv-teardown-requeue"));
      expect(fake.persistCount()).toBe(1);

      const turn2 = startVoiceTurn(
        makeTurnOptions(undefined, "conv-teardown-requeue"),
      );
      await flushMicrotasks();
      expect(fake.persistCount()).toBe(1);

      // The drain retakes the lock in the same window the teardown settles.
      fake.setProcessingFlag(true);
      releaseAgentLoop();
      await flushMicrotasks();
      await turn2;

      // Turn 2 consulted waitForIdle for the retaken lock instead of
      // failing inside persistUserMessage.
      expect(fake.waitForIdleCalls.length).toBe(1);
      expect(fake.persistCount()).toBe(2);
    });

    test("an abort while waiting on a wedged prior teardown throws the turn-aborted error", async () => {
      const controller = new AbortController();
      const fake = makeFakeConversation({
        processing: false,
        // Wedged: the prior turn's agent loop never settles, so its
        // teardown never runs.
        runAgentLoop: () => new Promise<void>(() => {}),
      });
      fakeConversation = fake.conversation;

      await startVoiceTurn(makeTurnOptions(undefined, "conv-teardown-wedged"));
      expect(fake.persistCount()).toBe(1);

      const turn2 = startVoiceTurn(
        makeTurnOptions(controller.signal, "conv-teardown-wedged"),
      );
      await flushMicrotasks();
      controller.abort();
      await expect(turn2).rejects.toThrow(
        "Turn aborted while waiting for conversation",
      );
      expect(fake.persistCount()).toBe(1);
    });
  });

  describe("startVoiceTurn queued-message drain race", () => {
    test("a drain that retakes the lock on the idle transition is waited out", async () => {
      // Models a prior NON-voice turn (no teardown entry) finishing with a
      // queued text message: the same `finally` that resolves the idle wait
      // hands the lock straight to `drainQueue`. The barge-in must wait the
      // drained turn out within its budget — not race the drain's persist or
      // throw the terminal busy error.
      let waitCount = 0;
      const fake = makeFakeConversation({
        processing: true,
        hasQueuedMessages: () => waitCount < 2,
        waitForIdle: async () => {
          waitCount += 1;
          if (waitCount === 1) {
            // The prior turn released, and its queued-message drain retook
            // the lock in the same window — isProcessing() stays true.
            return true;
          }
          // The drained turn completed; the lock releases for real.
          fake.setProcessingFlag(false);
          return true;
        },
      });
      fakeConversation = fake.conversation;

      const handle = await startVoiceTurn(makeTurnOptions());

      expect(handle.turnId).toBeString();
      expect(fake.waitForIdleCalls.length).toBe(2);
      expect(fake.persistCount()).toBe(1);
    });

    test("a persist that loses the lock race to the drain waits and retries once", async () => {
      // TOCTOU: the wait loop saw an idle conversation with no visible queued
      // work, but the drain's persist took the lock before this turn's persist
      // ran. The first persist throws the exact busy error; the bridge
      // uninstalls its voice turn state, waits for idle, re-installs, and
      // retries the persist once.
      const events: string[] = [];
      const fake = makeFakeConversation({
        processing: false,
        events,
        waitForIdle: async () => {
          events.push("wait:resolved");
          // The drained turn completes during the retry wait.
          fake.setProcessingFlag(false);
          return true;
        },
        onPersist: (attempt) => {
          if (attempt === 1) {
            fake.setProcessingFlag(true);
            throw new Error("Conversation is already processing a message");
          }
        },
      });
      // Record install/uninstall markers for the state the drained turn must
      // never see: the phone control prompt and the caller trust context.
      // The markers also store the value: the bridge's per-field
      // compare-and-restore only reverts a field that still holds the value
      // this turn installed.
      const conv: {
        voiceCallControlPrompt?: string;
        trustContext?: unknown;
        setVoiceCallControlPrompt: (prompt: string | null) => void;
        setTrustContext: (ctx: unknown) => void;
      } = fake.conversation;
      conv.setVoiceCallControlPrompt = (prompt) => {
        conv.voiceCallControlPrompt = prompt ?? undefined;
        events.push(prompt === null ? "prompt:clear" : "prompt:install");
      };
      conv.setTrustContext = (ctx) => {
        conv.trustContext = ctx ?? undefined;
        events.push(
          ctx === null || ctx === undefined ? "trust:clear" : "trust:install",
        );
      };
      fakeConversation = fake.conversation;

      const persistedIds: string[] = [];
      const handle = await startVoiceTurn({
        ...makeTurnOptions(),
        trustContext: { sourceChannel: "phone", trustClass: "guardian" },
        callbacks: {
          persisted_user_message_id: (id) => persistedIds.push(id),
        },
      });
      await flushMicrotasks();

      expect(handle.turnId).toBeString();
      expect(events).toEqual([
        // Initial install, then the losing persist attempt.
        "trust:install",
        "prompt:install",
        "persist",
        // Uninstalled BEFORE the retry wait resolves — the drained turn that
        // holds the lock must not run with the phone prompt or caller trust.
        "trust:clear",
        "prompt:clear",
        "wait:resolved",
        // Re-installed before the successful retry persist.
        "trust:install",
        "prompt:install",
        "persist",
        "client:install",
        // The turn's own finally releases the state again.
        "trust:clear",
        "prompt:clear",
        "client:reset",
      ]);
      expect(fake.persistCount()).toBe(2);
      expect(fake.waitForIdleCalls.length).toBe(1);
      // The retried persist's row id is the one reported to the client.
      expect(persistedIds).toEqual(["msg-2"]);
    });

    test("a busy persist whose retry wait exhausts the budget throws the exact busy error", async () => {
      const fake = makeFakeConversation({
        processing: false,
        // The retry wait times out — the drained turn holds the lock past
        // the remaining budget.
        waitForIdle: async () => false,
        onPersist: () => {
          fake.setProcessingFlag(true);
          throw new Error("Conversation is already processing a message");
        },
      });
      fakeConversation = fake.conversation;

      await expect(startVoiceTurn(makeTurnOptions())).rejects.toThrow(
        "Conversation is already processing a message",
      );
      expect(fake.persistCount()).toBe(1);
      expect(fake.waitForIdleCalls.length).toBe(1);
    });

    test("the busy-persist retry happens at most once", async () => {
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: async () => true,
        onPersist: () => {
          throw new Error("Conversation is already processing a message");
        },
      });
      fakeConversation = fake.conversation;

      await expect(startVoiceTurn(makeTurnOptions())).rejects.toThrow(
        "Conversation is already processing a message",
      );
      expect(fake.persistCount()).toBe(2);
      expect(fake.waitForIdleCalls.length).toBe(1);
    });

    test("an abort during the busy-persist retry wait throws the turn-aborted error", async () => {
      const controller = new AbortController();
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: ({ signal }) =>
          new Promise<boolean>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        onPersist: () => {
          throw new Error("Conversation is already processing a message");
        },
      });
      fakeConversation = fake.conversation;

      const turnPromise = startVoiceTurn(makeTurnOptions(controller.signal));
      await flushMicrotasks();
      controller.abort();
      await expect(turnPromise).rejects.toThrow(
        "Turn aborted while waiting for conversation",
      );
      expect(fake.persistCount()).toBe(1);
    });
  });

  describe("startVoiceTurn actor principal", () => {
    // The turn's actor is what host proxies match connected desktop clients
    // against (`pickSameUserAutoResolve`). A turn that carries none matches no
    // client, so every computer-use call it makes is refused however healthy
    // the connected client is.

    test("stamps the caller's actor for the duration of the turn", async () => {
      const statesAtPersist: FakeTurnState[] = [];
      const fake = makeFakeConversation({
        processing: false,
        onPersist: () => {
          statesAtPersist.push(readState());
        },
      });
      const readState = wireTurnState(fake.conversation, {});
      fakeConversation = fake.conversation;

      await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-actor-stamp"),
        actorPrincipalId: "principal-guardian",
      });

      expect(statesAtPersist.length).toBe(1);
      expect(statesAtPersist[0]!.actorPrincipalId).toBe("principal-guardian");
    });

    /**
     * A phone caller is whoever dialled in. Resolving them to a desktop client
     * would hand an inbound caller the owner's machine, so the telephony path
     * passes no actor and the turn must not invent one.
     */
    test("a turn with no caller actor leaves the conversation without one", async () => {
      const statesAtPersist: FakeTurnState[] = [];
      const fake = makeFakeConversation({
        processing: false,
        onPersist: () => {
          statesAtPersist.push(readState());
        },
      });
      const readState = wireTurnState(fake.conversation, {});
      fakeConversation = fake.conversation;

      await startVoiceTurn(makeTurnOptions(undefined, "conv-actor-absent"));

      expect(statesAtPersist.length).toBe(1);
      expect(statesAtPersist[0]!.actorPrincipalId).toBeUndefined();
    });

    /** The stamp is the turn's, so it goes when the turn does. */
    test("releases the actor when the turn ends", async () => {
      const fake = makeFakeConversation({ processing: false });
      const readState = wireTurnState(fake.conversation, {});
      fakeConversation = fake.conversation;

      const handle = await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-actor-release"),
        actorPrincipalId: "principal-guardian",
      });
      handle.abort();
      await flushMicrotasks();

      expect(readState().actorPrincipalId).toBeUndefined();
    });

    /**
     * The release is not unconditional. `runAgentLoopImpl` gives up the
     * processing claim before the turn-boundary commit is awaited, so a retry
     * can take the conversation and stamp its own actor while this turn is
     * still unwinding. The retry route installs no auth-context fallback, so a
     * clear on the way out would leave it with no actor at all and its
     * host-proxy calls refused.
     */
    test("does not clear an actor another turn stamped while this one unwound", async () => {
      let conv: { currentTurnSourceActorPrincipalId?: string } | null = null;
      const fake = makeFakeConversation({
        processing: false,
        runAgentLoop: async () => {
          conv!.currentTurnSourceActorPrincipalId = "principal-retry";
        },
      });
      conv = fake.conversation;
      const readState = wireTurnState(fake.conversation, {});
      fakeConversation = fake.conversation;

      const handle = await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-actor-release-guard"),
        actorPrincipalId: "principal-guardian",
      });
      handle.abort();
      await flushMicrotasks();

      expect(readState().actorPrincipalId).toBe("principal-retry");
    });
  });

  describe("startVoiceTurn race-loss state restore", () => {
    // A busy persist means a concurrent turn (the lock winner) is running with
    // per-turn state it installed. Every race-loss path must put the winner's
    // values back — clearing to defaults would null the winner's trust context
    // and capabilities mid-run and reset its assistantId to "self".

    test("losing the persist race restores the winner's values for the duration of the retry wait", async () => {
      const winnerState = makeWinnerState();
      const statesDuringWait: FakeTurnState[] = [];
      const statesAtRetryPersist: FakeTurnState[] = [];
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: async () => {
          statesDuringWait.push(readState());
          fake.setProcessingFlag(false);
          return true;
        },
        onPersist: (attempt) => {
          if (attempt === 1) {
            fake.setProcessingFlag(true);
            throw new Error("Conversation is already processing a message");
          }
          statesAtRetryPersist.push(readState());
        },
      });
      const readState = wireTurnState(fake.conversation, winnerState);
      fakeConversation = fake.conversation;

      await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-race-loss-restore"),
        callSessionId: "session-voice-loser",
        trustContext: { sourceChannel: "phone", trustClass: "guardian" },
      });

      // During the retry wait the conversation reads back the WINNER's values
      // — including the turn channel/interface contexts — not nulls/defaults.
      expect(statesDuringWait).toEqual([winnerState]);
      // After the wait and the successful retry, the voice turn's values are
      // installed again.
      expect(statesAtRetryPersist.length).toBe(1);
      const retryState = statesAtRetryPersist[0]!;
      expect(retryState.assistantId).toBe("self");
      expect(retryState.callSessionId).toBe("session-voice-loser");
      expect(retryState.trustContext).toEqual({
        sourceChannel: "phone",
        trustClass: "guardian",
      });
      expect(retryState.turnChannelContext).toEqual({
        userMessageChannel: "phone",
        assistantMessageChannel: "phone",
      });
      expect(retryState.turnInterfaceContext).toEqual({
        userMessageInterface: "phone",
        assistantMessageInterface: "phone",
      });
      expect(retryState.voiceCallControlPrompt).toContain("voice_call_control");
    });

    /**
     * The winner here is an ordinary message turn, which stamps the actor
     * directly (`conversation-routes`, `conversation-process`) rather than
     * through this bridge. It shares the guardian, so it writes the identical
     * string this turn did and the field cannot say which of them wrote it.
     * Reverting on that would hand the winner a principal from an earlier turn,
     * and automatic host-client resolution would then go looking for that other
     * principal's desktop.
     */
    test("an ordinary turn's actor stamp is not reverted by a losing voice turn", async () => {
      const statesDuringWait: FakeTurnState[] = [];
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: async () => {
          statesDuringWait.push(readState());
          fake.setProcessingFlag(false);
          return true;
        },
        onPersist: (attempt) => {
          if (attempt === 1) {
            // The winner takes the conversation and stamps the same guardian,
            // the way an ordinary turn does: a direct write, counted but
            // otherwise invisible to this bridge.
            fake.conversation.currentTurnSourceActorPrincipalId =
              "principal-guardian";
            fake.setProcessingFlag(true);
            throw new Error("Conversation is already processing a message");
          }
        },
      });
      // What an earlier turn left resident, and what a value-based revert would
      // wrongly put back.
      const readState = wireTurnState(fake.conversation, {
        actorPrincipalId: "principal-other",
      });
      fakeConversation = fake.conversation;

      await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-race-ordinary-winner"),
        callSessionId: "session-voice-loser",
        actorPrincipalId: "principal-guardian",
      });

      expect(statesDuringWait.length).toBe(1);
      expect(statesDuringWait[0]!.actorPrincipalId).toBe("principal-guardian");
    });

    test("a busy persist whose retry wait exhausts the budget leaves the winner's values in place", async () => {
      const winnerState = makeWinnerState();
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: async () => false,
        onPersist: () => {
          fake.setProcessingFlag(true);
          throw new Error("Conversation is already processing a message");
        },
      });
      const readState = wireTurnState(fake.conversation, winnerState);
      fakeConversation = fake.conversation;

      await expect(
        startVoiceTurn({
          ...makeTurnOptions(undefined, "conv-race-budget-restore"),
          callSessionId: "session-voice-loser",
          trustContext: { sourceChannel: "phone", trustClass: "guardian" },
        }),
      ).rejects.toThrow("Conversation is already processing a message");
      // The voice turn never ran, so it leaves zero trace: the conversation is
      // exactly as the winner had it, not reset to defaults.
      expect(readState()).toEqual(winnerState);
    });

    test("a retry persist that stays busy leaves the winner's values in place", async () => {
      const winnerState = makeWinnerState();
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: async () => true,
        onPersist: () => {
          throw new Error("Conversation is already processing a message");
        },
      });
      const readState = wireTurnState(fake.conversation, winnerState);
      fakeConversation = fake.conversation;

      await expect(
        startVoiceTurn({
          ...makeTurnOptions(undefined, "conv-race-retry-busy-restore"),
          trustContext: { sourceChannel: "phone", trustClass: "guardian" },
        }),
      ).rejects.toThrow("Conversation is already processing a message");
      expect(fake.persistCount()).toBe(2);
      expect(readState()).toEqual(winnerState);
    });

    test("an abort during the busy-persist retry wait leaves the winner's values in place", async () => {
      const winnerState = makeWinnerState();
      const controller = new AbortController();
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: ({ signal }) =>
          new Promise<boolean>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        onPersist: () => {
          fake.setProcessingFlag(true);
          throw new Error("Conversation is already processing a message");
        },
      });
      const readState = wireTurnState(fake.conversation, winnerState);
      fakeConversation = fake.conversation;

      const turnPromise = startVoiceTurn({
        ...makeTurnOptions(controller.signal, "conv-race-abort-restore"),
        trustContext: { sourceChannel: "phone", trustClass: "guardian" },
      });
      await flushMicrotasks();
      controller.abort();
      await expect(turnPromise).rejects.toThrow(
        "Turn aborted while waiting for conversation",
      );
      expect(readState()).toEqual(winnerState);
    });

    test("a busy persist with the wait budget already exhausted still restores the winner", async () => {
      // The wait loop can consume the entire budget before the persist's busy
      // throw; the busy failure must still route to restore (a live winner
      // holds the lock), not to cleanup's reset-to-defaults.
      const winnerState = makeWinnerState();
      const fake = makeFakeConversation({
        processing: true,
        waitForIdle: async () => {
          // The lock releases, but only after the full wait budget elapsed.
          setSystemTime(new Date(Date.now() + 100 + ABORT_WATCHDOG_MS + 1001));
          fake.setProcessingFlag(false);
          return true;
        },
        onPersist: () => {
          fake.setProcessingFlag(true);
          throw new Error("Conversation is already processing a message");
        },
      });
      const readState = wireTurnState(fake.conversation, winnerState);
      fakeConversation = fake.conversation;

      try {
        await expect(
          startVoiceTurn({
            ...makeTurnOptions(undefined, "conv-race-zero-budget-restore"),
            trustContext: { sourceChannel: "phone", trustClass: "guardian" },
          }),
        ).rejects.toThrow("Conversation is already processing a message");
      } finally {
        setSystemTime();
      }
      expect(fake.persistCount()).toBe(1);
      expect(readState()).toEqual(winnerState);
    });

    test("fields the winner overwrote mid-persist are left with the winner's values", async () => {
      // persistUserMessage yields before its busy check, so the winner can
      // install its own values AFTER this turn's install. The restore must be
      // per-field: revert only fields still holding this turn's values.
      const winnerState = makeWinnerState();
      const overwrittenTrust = {
        sourceChannel: "web",
        trustClass: "owner-overwrite",
      };
      const overwrittenChannelContext = {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      };
      const statesDuringWait: FakeTurnState[] = [];
      const fake = makeFakeConversation({
        processing: false,
        waitForIdle: async () => {
          statesDuringWait.push(readState());
          fake.setProcessingFlag(false);
          return true;
        },
        onPersist: (attempt) => {
          if (attempt === 1) {
            // The winner installs its own trust + turn channel context during
            // the persist await, then the busy throw lands here.
            const conv = fake.conversation;
            conv.setTrustContext(overwrittenTrust);
            conv.setTurnChannelContext(overwrittenChannelContext);
            fake.setProcessingFlag(true);
            throw new Error("Conversation is already processing a message");
          }
        },
      });
      const readState = wireTurnState(fake.conversation, winnerState);
      fakeConversation = fake.conversation;

      await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-race-partial-overwrite"),
        callSessionId: "session-voice-loser",
        trustContext: { sourceChannel: "phone", trustClass: "guardian" },
      });

      // During the wait: fields the winner overwrote keep the WINNER's values;
      // fields only this turn touched are restored to the pre-install state.
      expect(statesDuringWait.length).toBe(1);
      const waited = statesDuringWait[0]!;
      expect(waited.trustContext).toBe(overwrittenTrust);
      expect(waited.turnChannelContext).toBe(overwrittenChannelContext);
      expect(waited.voiceCallControlPrompt).toBe(
        winnerState.voiceCallControlPrompt,
      );
      expect(waited.channelCapabilities).toBe(winnerState.channelCapabilities);
      expect(waited.callSessionId).toBe(winnerState.callSessionId);
      expect(waited.assistantId).toBe(winnerState.assistantId);
    });
  });

  describe("startVoiceTurn tool-event forwarding", () => {
    // The agent loop's tool_use_start / tool_result events reach the voice
    // callbacks so the session can track per-turn tool activity. The bridge is
    // the single truncation point for tool results — the raw result can be
    // huge and must never travel further into the voice layer.

    /** Scripts runAgentLoop to emit the given agent-loop events in order. */
    function makeEventEmittingConversation(events: AssistantEvent[]) {
      const fake = makeFakeConversation({ processing: false });
      fake.conversation.runAgentLoop = async (...args) => {
        const onEvent = args[2]?.onEvent;
        if (!onEvent) {
          throw new Error("Expected a voice event callback");
        }
        for (const event of events) {
          onEvent(event);
        }
      };
      fakeConversation = fake.conversation;
    }

    test("tool_use_start delivers the tool name, input, and active allowlist", async () => {
      makeEventEmittingConversation([
        {
          type: "tool_use_start",
          toolName: "web_search",
          input: { query: "weather" },
          toolUseId: "toolu-1",
        },
      ]);
      fakeConversation.allowedToolNames = new Set(["web_search"]);

      const starts: Array<{ toolName: string; detail?: unknown }> = [];
      await startVoiceTurn({
        ...makeTurnOptions(),
        callbacks: {
          tool_use_start: (toolName, detail) =>
            starts.push({ toolName, detail }),
        },
      });
      await flushMicrotasks();

      expect(starts).toEqual([
        {
          toolName: "web_search",
          detail: {
            toolUseId: "toolu-1",
            input: { query: "weather" },
            allowedToolNames: new Set(["web_search"]),
          },
        },
      ]);
    });

    test("tool_result delivers name, id, isError, and a preview truncated to the max preview length", async () => {
      const longResult = "x".repeat(TOOL_RESULT_PREVIEW_MAX_CHARS + 100);
      makeEventEmittingConversation([
        {
          type: "tool_result",
          toolName: "web_search",
          result: longResult,
          isError: true,
          toolUseId: "toolu-1",
        },
      ]);

      const results: unknown[] = [];
      await startVoiceTurn({
        ...makeTurnOptions(),
        callbacks: {
          tool_result: (event) => results.push(event),
        },
      });
      await flushMicrotasks();

      // The shared `truncate` util caps at the max preview length including
      // its "..." truncation marker.
      const truncationMarker = "...";
      const expectedPreview =
        "x".repeat(TOOL_RESULT_PREVIEW_MAX_CHARS - truncationMarker.length) +
        truncationMarker;
      expect(expectedPreview).toHaveLength(TOOL_RESULT_PREVIEW_MAX_CHARS);
      expect(results).toEqual([
        {
          toolName: "web_search",
          toolUseId: "toolu-1",
          isError: true,
          resultPreview: expectedPreview,
        },
      ]);
    });

    test("tool_result forwards prod-shaped local-tool payloads, including one without a toolUseId", async () => {
      // Local tools emit tool_result with the tool's real name; toolUseId is
      // optional on the wire, so the name must survive the bridge for the
      // session's name-fallback correlation.
      makeEventEmittingConversation([
        {
          type: "tool_result",
          toolName: "bash",
          result: "total 4",
          isError: false,
          toolUseId: "toolu-1",
        },
        {
          type: "tool_result",
          toolName: "file_read",
          result: "file contents",
        },
      ]);

      const results: unknown[] = [];
      await startVoiceTurn({
        ...makeTurnOptions(),
        callbacks: {
          tool_result: (event) => results.push(event),
        },
      });
      await flushMicrotasks();

      expect(results).toEqual([
        {
          toolName: "bash",
          toolUseId: "toolu-1",
          isError: false,
          resultPreview: "total 4",
        },
        {
          toolName: "file_read",
          toolUseId: undefined,
          isError: undefined,
          resultPreview: "file contents",
        },
      ]);
    });

    test("a callbacks object without the tool-event members doesn't throw", async () => {
      makeEventEmittingConversation([
        {
          type: "tool_use_start",
          toolName: "web_search",
          input: {},
          toolUseId: "toolu-1",
        },
        {
          type: "tool_result",
          toolName: "web_search",
          result: "ok",
          toolUseId: "toolu-1",
        },
      ]);

      const handle = await startVoiceTurn({
        ...makeTurnOptions(),
        callbacks: {},
      });
      await flushMicrotasks();

      expect(handle.turnId).toBeString();
    });
  });

  describe("front-door leg tool suppression", () => {
    test("tools are disabled for exactly the front-door loop's duration", async () => {
      let depthDuringLoop = -1;
      const fake = makeFakeConversation({
        processing: false,
        runAgentLoop: async () => {
          depthDuringLoop = fake.conversation.toolsDisabledDepth;
        },
      });
      fakeConversation = fake.conversation;

      await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-front-door-tools"),
        routingLeg: "front-door",
      });
      await flushMicrotasks();

      // Suppressed while the loop ran; the finally released it.
      expect(depthDuringLoop).toBe(1);
      expect(fake.conversation.toolsDisabledDepth).toBe(0);
    });

    test("non-routed and escalated legs leave tools enabled", async () => {
      for (const routingLeg of [undefined, "escalated" as const]) {
        let depthDuringLoop = -1;
        const fake = makeFakeConversation({
          processing: false,
          runAgentLoop: async () => {
            depthDuringLoop = fake.conversation.toolsDisabledDepth;
          },
        });
        fakeConversation = fake.conversation;

        await startVoiceTurn({
          ...makeTurnOptions(undefined, "conv-tools-untouched"),
          ...(routingLeg ? { routingLeg } : {}),
        });
        await flushMicrotasks();

        expect(depthDuringLoop).toBe(0);
        expect(fake.conversation.toolsDisabledDepth).toBe(0);
      }
    });
  });

  describe("desktop skill preactivation", () => {
    afterEach(() => clearHubClients(assistantEventHub));

    async function preactivatedFor(turn: Record<string, unknown>): Promise<{
      skillIds: string[];
      proxyInterfaces: unknown[];
      skillIdsDuringLoop: string[];
      promptDuringLoop: string | null;
    }> {
      const skillIds: string[] = [];
      const proxyInterfaces: unknown[] = [];
      let skillIdsDuringLoop: string[] = [];
      let prompt: string | null = null;
      let promptDuringLoop: string | null = null;
      const fake = makeFakeConversation({
        processing: false,
        runAgentLoop: async () => {
          skillIdsDuringLoop = [...skillIds];
          promptDuringLoop = prompt;
        },
      });
      Object.assign(fake.conversation, {
        setVoiceCallControlPrompt: (value: string | null) => {
          prompt = value;
        },
        addPreactivatedSkillId: (id: string) => {
          skillIds.push(id);
        },
        ensureHostProxiesForTurn: (sourceInterface: unknown) => {
          proxyInterfaces.push(sourceInterface);
        },
      });
      fakeConversation = fake.conversation;

      await startVoiceTurn({
        ...makeTurnOptions(undefined, "conv-desktop-skills"),
        userMessageInterface: "macos",
        ...turn,
      });
      await flushMicrotasks();
      return {
        skillIds,
        proxyInterfaces,
        skillIdsDuringLoop,
        promptDuringLoop,
      };
    }

    test("a shared-screen turn receives the annotation instructions and schemas before inference", async () => {
      registerHubClient({
        hub: assistantEventHub,
        clientId: "annotation-client",
        interfaceId: "macos",
        actorPrincipalId: "user-123",
        capabilities: ["host_cu", "host_cu_annotate"],
      });
      const result = await preactivatedFor({
        routingLeg: "escalated",
        macosDesktopSession: true,
        screenSharing: true,
        actorPrincipalId: "user-123",
      });
      expect(result.skillIdsDuringLoop).toContain("computer-use");
      expect(result.promptDuringLoop).toContain(
        "The pointing contract is preloaded for this turn",
      );
      expect(result.promptDuringLoop).toContain(
        "measured from the frame you were last shown",
      );
      expect(result.promptDuringLoop).toContain("computer_use_point_at");
      expect(result.promptDuringLoop).toContain("computer_use_clear_marks");
      expect(result.promptDuringLoop).toContain('"target"');
      expect(result.promptDuringLoop).toContain("skill_execute");
    });

    test("a shared-screen turn is offered the surface's controls beside the instructions", async () => {
      registerHubClient({
        hub: assistantEventHub,
        clientId: "annotation-client",
        interfaceId: "macos",
        actorPrincipalId: "user-123",
        capabilities: ["host_cu", "host_cu_annotate"],
      });
      const result = await preactivatedFor({
        routingLeg: "escalated",
        macosDesktopSession: true,
        screenSharing: true,
        actorPrincipalId: "user-123",
        shareTargets: {
          targets: [
            {
              id: "t1",
              label: "root_Filters",
              role: "AXButton",
              section: "Toolbar",
              x: 0.8,
              y: 0.05,
              width: 0.05,
              height: 0.03,
            },
          ],
          total: 1,
        },
      });
      expect(result.promptDuringLoop).toContain(
        "The pointing contract is preloaded for this turn",
      );
      expect(result.promptDuringLoop).toContain("<shared_screen_controls>");
      expect(result.promptDuringLoop).toContain(
        '- "root_Filters" (button, top right, in "Toolbar")',
      );
    });

    test("a shared-screen turn with no snapshot keeps the instructions alone", async () => {
      registerHubClient({
        hub: assistantEventHub,
        clientId: "annotation-client",
        interfaceId: "macos",
        actorPrincipalId: "user-123",
        capabilities: ["host_cu", "host_cu_annotate"],
      });
      const result = await preactivatedFor({
        routingLeg: "escalated",
        macosDesktopSession: true,
        screenSharing: true,
        actorPrincipalId: "user-123",
      });
      expect(result.promptDuringLoop).toContain(
        "The pointing contract is preloaded for this turn",
      );
      expect(result.promptDuringLoop).not.toContain("<shared_screen_controls>");
    });

    test.each([
      { screenSharing: false },
      { actorPrincipalId: "other-user" },
      { routingLeg: "front-door" },
      { macosDesktopSession: false },
    ])(
      "does not preload annotation for an ineligible turn: %j",
      async (override) => {
        registerHubClient({
          hub: assistantEventHub,
          clientId: "annotation-client",
          interfaceId: "macos",
          actorPrincipalId: "user-123",
          capabilities: ["host_cu", "host_cu_annotate"],
        });
        const result = await preactivatedFor({
          routingLeg: "escalated",
          macosDesktopSession: true,
          screenSharing: true,
          actorPrincipalId: "user-123",
          ...override,
        });
        expect(result.promptDuringLoop).not.toContain(
          "The pointing contract is preloaded for this turn",
        );
      },
    );

    test("an escalated leg of a macOS desktop session starts with computer use active", async () => {
      const result = await preactivatedFor({
        routingLeg: "escalated",
        macosDesktopSession: true,
      });

      expect(result.skillIdsDuringLoop).toContain("computer-use");
      expect(result.proxyInterfaces).toEqual(["macos"]);
    });

    test("a session from any other client leaves the desktop skills to be loaded", async () => {
      const result = await preactivatedFor({ routingLeg: "escalated" });

      expect(result.skillIds).toEqual([]);
      expect(result.proxyInterfaces).toEqual([]);
    });

    test("the toolless front-door leg is never preactivated", async () => {
      const result = await preactivatedFor({
        routingLeg: "front-door",
        macosDesktopSession: true,
      });

      expect(result.skillIds).toEqual([]);
      expect(result.proxyInterfaces).toEqual([]);
    });
  });

  describe("cutFrontDoorContentAtVerdict", () => {
    test("null when the content carries no verdict token (committed answer)", () => {
      expect(
        cutFrontDoorContentAtVerdict([
          { type: "text", text: "It is Tuesday." },
        ]),
      ).toBeNull();
    });

    test("an escalated leg reduces to its capped spoken bridge", () => {
      const cut = cutFrontDoorContentAtVerdict([
        {
          type: "text",
          text: "[1] Let me check your calendar. weak answer past the cap",
        },
      ]);
      expect(cut?.blocks).toEqual([
        { type: "text", text: "Let me check your calendar." },
      ]);
      expect(cut?.spokenText).toBe("Let me check your calendar.");
    });

    test("a verdict split across blocks is still recognized from the joined text", () => {
      const cut = cutFrontDoorContentAtVerdict([
        { type: "text", text: "[1" },
        { type: "text", text: "] One moment. " },
        { type: "text", text: "trailing weak text in its own block" },
      ]);
      expect(cut?.blocks).toEqual([{ type: "text", text: "One moment." }]);
      expect(cut?.spokenText).toBe("One moment.");
    });

    test("a bare escalate verdict yields empty spoken text (delete-the-row signal)", () => {
      const cut = cutFrontDoorContentAtVerdict([{ type: "text", text: "[1]" }]);
      expect(cut?.blocks).toEqual([]);
      expect(cut?.spokenText).toBe("");
    });

    test("a terminal verdict split across blocks preserves all released speech", () => {
      const bridge = "Let me check. I will highlight the Rotate control.";
      const cut = cutFrontDoorContentAtVerdict([
        { type: "text", text: `${bridge} [` },
        { type: "text", text: "ESCALATE] " },
      ]);
      expect(cut).toEqual({
        blocks: [{ type: "text", text: bridge }],
        spokenText: bridge,
      });
    });

    test("stray verdict tokens inside an answer are stripped, not treated as escalation", () => {
      const cut = cutFrontDoorContentAtVerdict([
        { type: "text", text: "It is Tuesday [0] indeed." },
      ]);
      expect(cut?.blocks).toEqual([
        { type: "text", text: "It is Tuesday  indeed." },
      ]);
      expect(cut?.spokenText).toBe("It is Tuesday  indeed.");
    });
  });

  /**
   * The front-door leg's raw stream is a control plane: its leading tokens are
   * the routing verdict, not speech. The hub broadcast (web / passive devices)
   * must never carry those tokens, and must still carry every word of real
   * assistant content: an over-broad filter would leave the shared transcript
   * silent or truncated, which is worse than the leak it fixes.
   */
  describe("front-door hub stream gate", () => {
    beforeEach(resetCrudLog);

    /**
     * Conversation whose scripted agent loop announces a reserved row, streams
     * `deltas` in order, then ends the leg with `finalEvent`.
     */
    function makeStreamingConversation(
      deltas: readonly string[],
      finalEvent:
        | "message_complete"
        | "generation_cancelled" = "message_complete",
    ): void {
      const fake = makeFakeConversation({ processing: false });
      fake.conversation.runAgentLoop = async (...args) => {
        const onEvent = args[2]?.onEvent;
        if (!onEvent) {
          throw new Error("Expected a voice event callback");
        }
        onEvent({
          type: "assistant_turn_start",
          messageId: "assistant-row-1",
          conversationId: "conv-voice-bridge-test",
        });
        for (const text of deltas) {
          onEvent({
            type: "assistant_text_delta",
            text,
            messageId: "assistant-row-1",
            conversationId: "conv-voice-bridge-test",
          });
        }
        onEvent({
          type: finalEvent,
          ...(finalEvent === "message_complete"
            ? { messageId: "assistant-row-1" }
            : {}),
          conversationId: "conv-voice-bridge-test",
        });
      };
      fakeConversation = fake.conversation;
    }

    /** The text of every `assistant_text_delta` `turn` publishes to the hub. */
    async function collectBroadcastText(
      turn: () => Promise<unknown>,
    ): Promise<string[]> {
      const texts: string[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "process",
        filter: { conversationId: "conv-voice-bridge-test" },
        callback: (event) => {
          const msg: { type: string; text?: string } = event.message;
          if (msg.type === "assistant_text_delta") {
            texts.push(msg.text ?? "");
          }
        },
      });
      try {
        await turn();
        // The hub publishes off a promise chain, so every broadcast costs a
        // few microtask hops before it reaches a subscriber.
        await new Promise((resolve) => setTimeout(resolve, 0));
        await flushMicrotasks();
      } finally {
        subscription.dispose();
      }
      return texts;
    }

    test("an escalating leg broadcasts only the capped bridge, never the verdict token", async () => {
      makeStreamingConversation([
        "[1]",
        " Let me check your calendar.",
        " weak answer past the cap",
      ]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
      );

      expect(texts).toEqual(["Let me check your calendar."]);
      expect(texts.join("")).not.toContain(ESCALATE_VERDICT_TOKEN);
    });

    test("a front-door answer reaches the hub in full", async () => {
      makeStreamingConversation(["It is ", "Tuesday", ", and it is sunny."]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
      );

      expect(texts.join("")).toBe("It is Tuesday, and it is sunny.");
    });

    test("a terminal escalation never broadcasts marker fragments", async () => {
      makeStreamingConversation([
        "I will highlight it.",
        " [",
        "ESC",
        "ALATE",
        "]",
      ]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
      );

      expect(texts).toEqual(["I will highlight it.", " "]);
    });

    test("an answer waits on the escalation judge before reaching the hub", async () => {
      let openGate!: () => void;
      judgeEscalationGate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      judgeEscalationVerdict = false;
      makeStreamingConversation(["Sure, ", "it's Tuesday."]);
      try {
        const whilePending = await collectBroadcastText(() =>
          startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
        );
        expect(whilePending).toEqual([]);

        const afterClear = await collectBroadcastText(async () => {
          openGate();
          await new Promise((resolve) => setTimeout(resolve, 5));
        });
        expect(afterClear.join("")).toBe("Sure, it's Tuesday.");
      } finally {
        judgeEscalationGate = null;
      }
    });

    test.each([
      { deltas: ["Yeah okay, ", "I'll do it."] },
      { deltas: ["[ASK_GUARDIAN:"] },
    ])("an overruled answer never reaches the hub: %j", async ({ deltas }) => {
      judgeEscalationVerdict = true;
      makeStreamingConversation(deltas);

      const texts = await collectBroadcastText(async () => {
        const handle = await startVoiceTurn({
          ...makeTurnOptions(),
          routingLeg: "front-door",
        });
        // What the driver does with an escalate verdict on a held answer.
        void handle.escalationJudgement?.then((escalate) => {
          if (escalate) {
            handle.overrule?.();
          }
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
      });

      expect(texts).toEqual([]);
      judgeEscalationVerdict = false;
    });

    test("an answer that merely opens with a bracket is released in full", async () => {
      // "[" alone could still become the escalate token, so the gate holds it;
      // the next delta disproves the token and the whole prefix must come out.
      makeStreamingConversation(["[", "A] is the option to pick."]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
      );

      expect(texts.join("")).toBe("[A] is the option to pick.");
    });

    test("a hold verdict broadcasts nothing", async () => {
      makeStreamingConversation([HOLD_VERDICT_TOKEN]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({
          ...makeTurnOptions(),
          routingLeg: "front-door",
          unifiedVerdict: true,
        }),
      );

      expect(texts).toEqual([]);
    });

    test("a leg that completes mid-bridge broadcasts what it handed off with", async () => {
      makeStreamingConversation(["[1] Let me check"]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
      );

      expect(texts).toEqual(["Let me check"]);
    });

    test("a leg cancelled mid-bridge never hands off, so it broadcasts nothing", async () => {
      makeStreamingConversation(["[1] Let me check"], "generation_cancelled");

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" }),
      );

      expect(texts).toEqual([]);
    });

    test("the escalated continuation streams to the hub untouched", async () => {
      // The leg that produces the real answer is never gated: its deltas are
      // assistant speech from the first token.
      makeStreamingConversation(["Your next meeting ", "is at four."]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn({ ...makeTurnOptions(), routingLeg: "escalated" }),
      );

      expect(texts).toEqual(["Your next meeting ", "is at four."]);
    });

    test("an un-routed voice leg streams to the hub untouched", async () => {
      makeStreamingConversation(["[1] not a verdict here"]);

      const texts = await collectBroadcastText(() =>
        startVoiceTurn(makeTurnOptions()),
      );

      expect(texts).toEqual(["[1] not a verdict here"]);
    });
  });

  describe("transcript hygiene (teardown pass)", () => {
    beforeEach(resetCrudLog);

    function makeRow(text: string): MessageRow {
      return {
        id: "assistant-row-1",
        conversationId: "conv-voice-bridge-test",
        role: "assistant",
        content: [{ type: "text", text }],
        createdAt: 0,
        metadata: null,
        clientMessageId: null,
        finalized: 1,
      };
    }

    /**
     * Conversation whose scripted agent loop announces a reserved assistant
     * row via `assistant_turn_start` — the id the teardown hygiene pass
     * targets. With `holdLoopOpen` the loop stays in flight until released,
     * so a discard can land mid-turn.
     */
    function makeReservedRowConversation(opts?: { holdLoopOpen?: boolean }) {
      let release: () => void = () => {};
      const events: string[] = [];
      const fake = makeFakeConversation({ processing: false, events });
      fake.conversation.runAgentLoop = async (...args) => {
        const onEvent = args[2]?.onEvent;
        if (!onEvent) {
          throw new Error("Expected a voice event callback");
        }
        onEvent({
          type: "assistant_turn_start",
          messageId: "assistant-row-1",
          conversationId: "conv-voice-bridge-test",
        });
        if (opts?.holdLoopOpen) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
      };
      fakeConversation = fake.conversation;
      return { events, releaseLoop: () => release() };
    }

    test("an escalated leg's row is cut to the spoken bridge and history reloads", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () =>
        makeRow("[1] Let me check your calendar. weak answer past the cap");

      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      await flushMicrotasks();

      expect(crudLog.updates).toEqual([
        {
          messageId: "assistant-row-1",
          content: JSON.stringify([
            { type: "text", text: "Let me check your calendar." },
          ]),
        },
      ]);
      expect(crudLog.deletes).toHaveLength(0);
      // The escalated leg waits on this turn's teardown, so the reload below
      // is what guarantees the quality model never sees the marker text.
      expect(events).toContain("loadFromDb");
    });

    test("a bare-verdict row (canned fallback was the audio) is deleted", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("[1]");

      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      await flushMicrotasks();

      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toEqual(["assistant-row-1"]);
      expect(events).toContain("loadFromDb");
    });

    test("an answer the escalation judge overruled is deleted", async () => {
      const { events, releaseLoop } = makeReservedRowConversation({
        holdLoopOpen: true,
      });
      getMessageByIdImpl = () => makeRow("I'm adding it to the draft now.");

      const handle = await startVoiceTurn({
        ...makeTurnOptions(),
        routingLeg: "front-door",
      });
      await flushMicrotasks();
      handle.overrule?.();
      releaseLoop();
      await flushMicrotasks();

      // Only the unheard answer goes: the user row stays for the escalated leg.
      expect(crudLog.deletes).toEqual(["assistant-row-1"]);
      expect(events).toContain("loadFromDb");
    });

    test("a verdict that lands after the model finished still deletes the overruled row", async () => {
      let openGate!: () => void;
      judgeEscalationGate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      judgeEscalationVerdict = true;
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("Yeah okay, I'll do it.");
      try {
        const handle = await startVoiceTurn({
          ...makeTurnOptions(),
          routingLeg: "front-door",
        });
        void handle.escalationJudgement?.then((escalate) => {
          if (escalate) {
            handle.overrule?.();
          }
        });
        // The loop has finished; teardown hygiene waits on the verdict.
        await flushMicrotasks();
        expect(crudLog.deletes).toEqual([]);

        openGate();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await flushMicrotasks();

        expect(crudLog.deletes).toEqual(["assistant-row-1"]);
        expect(events).toContain("loadFromDb");
      } finally {
        judgeEscalationGate = null;
        judgeEscalationVerdict = false;
      }
    });

    test("a committed front-door answer (no verdict token) is left untouched", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("It is Tuesday.");

      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      await flushMicrotasks();

      expect(crudLog.reads).toEqual(["assistant-row-1"]);
      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toHaveLength(0);
      expect(events).not.toContain("loadFromDb");
    });

    test("a front-door answer ending with the minimize marker has the marker stripped", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("Here we go, watch the overlay. [-1]");

      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      await flushMicrotasks();

      expect(crudLog.updates).toEqual([
        {
          messageId: "assistant-row-1",
          content: JSON.stringify([
            { type: "text", text: "Here we go, watch the overlay." },
          ]),
        },
      ]);
      expect(crudLog.deletes).toHaveLength(0);
      expect(events).toContain("loadFromDb");
    });

    test("a marker-only front-door answer row is deleted", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("[-1]");

      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      await flushMicrotasks();

      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toEqual(["assistant-row-1"]);
      expect(events).toContain("loadFromDb");
    });

    test("a non-routed leg leaves verdict-token content untouched (verdict cutting is front-door-only)", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("[1] Anything at all");

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.reads).toEqual(["assistant-row-1"]);
      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toHaveLength(0);
      expect(events).not.toContain("loadFromDb");
    });

    test("a main-leg row containing the minimize marker persists with the marker stripped", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("Done, take a look [-1]");

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.updates).toEqual([
        {
          messageId: "assistant-row-1",
          content: JSON.stringify([
            { type: "text", text: "Done, take a look" },
          ]),
        },
      ]);
      expect(crudLog.deletes).toHaveLength(0);
      // The clean row must reach in-memory history and sync consumers.
      expect(events).toContain("loadFromDb");
    });

    test("a row ending with a session control marker persists with it stripped", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () =>
        makeRow("Muting you for thirty seconds. [MUTE:30]");

      await startVoiceTurn({ ...makeTurnOptions(), routingLeg: "front-door" });
      await flushMicrotasks();

      expect(crudLog.updates).toEqual([
        {
          messageId: "assistant-row-1",
          content: JSON.stringify([
            { type: "text", text: "Muting you for thirty seconds." },
          ]),
        },
      ]);
      expect(events).toContain("loadFromDb");
    });

    test("a mid-text [-1] (content, not command) leaves the row untouched", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () =>
        makeRow("The array [-1] sorts first, then the rest.");

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toHaveLength(0);
      expect(events).not.toContain("loadFromDb");
    });

    test("a marker-only main-leg row is deleted, not persisted as an empty bubble", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("[-1]");

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toEqual(["assistant-row-1"]);
      expect(events).toContain("loadFromDb");
    });

    test("a terminal marker split across text blocks is stripped whole", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => ({
        ...makeRow(""),
        content: [
          { type: "text", text: "Done, take a look [-" },
          { type: "text", text: "1]" },
        ],
      });

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.updates).toEqual([
        {
          messageId: "assistant-row-1",
          content: JSON.stringify([
            { type: "text", text: "Done, take a look" },
          ]),
        },
      ]);
      expect(crudLog.deletes).toHaveLength(0);
      expect(events).toContain("loadFromDb");
    });

    test("a marker-only row split across text blocks is deleted", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => ({
        ...makeRow(""),
        content: [
          { type: "text", text: "[-" },
          { type: "text", text: "1]" },
        ],
      });

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toEqual(["assistant-row-1"]);
      expect(events).toContain("loadFromDb");
    });

    test("a marker-only row with a surviving non-text block is rewritten, never deleted", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => ({
        ...makeRow("[-1]"),
        content: [
          { type: "text", text: "[-1]" },
          { type: "tool_use", id: "tool-1", name: "app_create", input: {} },
        ],
      });

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.deletes).toHaveLength(0);
      expect(crudLog.updates).toEqual([
        {
          messageId: "assistant-row-1",
          content: JSON.stringify([
            { type: "tool_use", id: "tool-1", name: "app_create", input: {} },
          ]),
        },
      ]);
      expect(events).toContain("loadFromDb");
    });

    test("a main-leg row without the minimize marker is never rewritten", async () => {
      const { events } = makeReservedRowConversation();
      getMessageByIdImpl = () => makeRow("Done, take a look.");

      await startVoiceTurn(makeTurnOptions());
      await flushMicrotasks();

      expect(crudLog.reads).toEqual(["assistant-row-1"]);
      expect(crudLog.updates).toHaveLength(0);
      expect(crudLog.deletes).toHaveLength(0);
      expect(events).not.toContain("loadFromDb");
    });

    test("a discarded speculative leg deletes its reserved assistant row at teardown", async () => {
      const { releaseLoop } = makeReservedRowConversation({
        holdLoopOpen: true,
      });

      const handle = await startVoiceTurn({
        ...makeTurnOptions(),
        routingLeg: "front-door",
        unifiedVerdict: true,
      });
      await flushMicrotasks();
      await handle.discard?.();

      // The discard rolls back the user row at once; the reserved assistant
      // row is only safe to remove after the loop settles (the stranded fold
      // would otherwise re-finalize it), so it goes at teardown.
      expect(crudLog.deletes).toContain("msg-1");
      expect(crudLog.deletes).not.toContain("assistant-row-1");

      releaseLoop();
      await flushMicrotasks();

      expect(crudLog.deletes).toContain("assistant-row-1");
    });
  });

  /** A persisted user message carrying a photo taken mid-call. */
  const PHOTO_HISTORY = [
    { role: "user", content: [{ type: "text", text: "here's a photo:" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "here's a photo:" },
        { type: "image", source: { type: "base64", data: "abc" } },
      ],
    },
  ];

  describe("startVoiceTurn with images in history", () => {
    async function runOptionsFor(opts: {
      messages?: Array<{ role: string; content: unknown[] }>;
      turn?: Record<string, unknown>;
    }): Promise<RunOptions> {
      const fake = makeFakeConversation({
        processing: false,
        ...(opts.messages ? { messages: opts.messages } : {}),
      });
      fakeConversation = fake.conversation;
      let runOptions: RunOptions = {};
      fake.conversation.runAgentLoop = async (...args) => {
        runOptions = args[2] ?? {};
      };
      await startVoiceTurn({ ...makeTurnOptions(), ...(opts.turn ?? {}) });
      return runOptions;
    }

    test("an image in history leaves the call-site profile in place", async () => {
      // A text-only model gets the image captioned by the image-fallback
      // plugin, the same as a typed turn, so no profile is pinned for it.
      const runOptions = await runOptionsFor({ messages: PHOTO_HISTORY });

      expect(runOptions.callSite).toBe("callAgent");
      expect(runOptions.overrideProfile).toBeUndefined();
      expect(runOptions.forceOverrideProfile).toBeUndefined();
    });

    test("a front-door leg is left alone — its own call site pins it", async () => {
      const runOptions = await runOptionsFor({
        messages: PHOTO_HISTORY,
        turn: { routingLeg: "front-door" },
      });

      expect(runOptions.overrideProfile).toBeUndefined();
      expect(runOptions.callSite).toBe("voiceFrontDoor");
    });

    test("an explicit routing pin still applies", async () => {
      const runOptions = await runOptionsFor({
        messages: PHOTO_HISTORY,
        turn: { overrideProfile: "quality-optimized" },
      });

      expect(runOptions.overrideProfile).toBe("quality-optimized");
    });
  });

  describe("startVoiceTurn escalated-leg profile pin", () => {
    test.each([
      { screenAction: true, screenSharing: true, expected: true },
      { screenAction: false, screenSharing: true, expected: false },
      { screenAction: true, screenSharing: false, expected: false },
      {
        screenAction: true,
        screenSharing: true,
        routingLeg: "front-door",
        expected: false,
      },
    ])(
      "skips fresh memory only for an escalated shared-screen action: %j",
      async ({ expected, ...turn }) => {
        const options = await runOptionsFor({ turn });
        expect(options.skipMemoryRetrieval).toBe(expected);
      },
    );
    beforeEach(() => {
      unresolvableProviderNames.clear();
    });

    afterEach(() => {
      unresolvableProviderNames.clear();
      setConfig("llm", {});
      setConfig("rateLimit", {});
    });

    async function runOptionsFor(opts: {
      messages?: Array<{ role: string; content: unknown[] }>;
      inferenceProfile?: string;
      inferenceProfileExpiresAt?: number;
      turn?: Record<string, unknown>;
    }): Promise<RunOptions> {
      const fake = makeFakeConversation({
        processing: false,
        ...(opts.messages ? { messages: opts.messages } : {}),
        ...(opts.inferenceProfile
          ? { inferenceProfile: opts.inferenceProfile }
          : {}),
        ...(opts.inferenceProfileExpiresAt !== undefined
          ? { inferenceProfileExpiresAt: opts.inferenceProfileExpiresAt }
          : {}),
      });
      fakeConversation = fake.conversation;
      let runOptions: RunOptions = {};
      fake.conversation.runAgentLoop = async (...args) => {
        runOptions = args[2] ?? {};
      };
      await startVoiceTurn({
        ...makeTurnOptions(),
        routingLeg: "escalated",
        ...(opts.turn ?? {}),
      });
      return runOptions;
    }

    function reportPreparedTarget(
      runOptions: RunOptions,
      overrideProfile: string,
    ): void {
      const onPrepared = runOptions.onFirstModelCallPrepared!;
      onPrepared({
        callSite: "mainAgent",
        overrideProfile,
        forceOverrideProfile: true,
        systemPrompt: "prepared prompt",
        tools: [],
      });
    }

    test("with no chat-model selection the leg keeps the call-site profile", async () => {
      const runOptions = await runOptionsFor({});

      expect(runOptions.callSite).toBe("callAgent");
      expect(runOptions.inferenceCallSite).toBe("mainAgent");
      expect(runOptions.overrideProfile).toBeUndefined();
      expect(runOptions.forceOverrideProfile).toBeUndefined();
    });

    test("the workspace chat-model selection pins the leg", async () => {
      // `callAgent`'s chain never consults `llm.activeProfile`, so without the
      // pin the hand-off would land on the site's shipped default while the
      // same conversation's typed turns run on the user's pick.
      setConfig("llm", { activeProfile: "quality-optimized" });

      const runOptions = await runOptionsFor({});

      expect(runOptions.callSite).toBe("callAgent");
      expect(runOptions.inferenceCallSite).toBe("mainAgent");
      expect(runOptions.overrideProfile).toBe("quality-optimized");
      expect(runOptions.forceOverrideProfile).toBe(true);
      expect(runOptions.onFirstModelCallPrepared).toBeFunction();
    });

    test("starts warming the finalized request without awaiting it", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });
      const runOptions = await runOptionsFor({});
      const warmPromptCache = mock(() => new Promise<void>(() => {}));
      fakeConversation.warmPromptCache = warmPromptCache;
      const onFirstModelCallPrepared = runOptions.onFirstModelCallPrepared!;
      const tools = [
        {
          name: "dynamic_tool",
          description: "Dynamic",
          input_schema: { type: "object" as const },
        },
      ];
      const turnAbort = new AbortController();

      expect(
        onFirstModelCallPrepared({
          callSite: "mainAgent",
          overrideProfile: "hook-selected-profile",
          forceOverrideProfile: true,
          signal: turnAbort.signal,
          systemPrompt: "hook-edited prompt",
          tools,
        }),
      ).toBeUndefined();

      expect(warmPromptCache).toHaveBeenCalledWith({
        callSite: "mainAgent",
        overrideProfile: "hook-selected-profile",
        forceOverrideProfile: true,
        signal: turnAbort.signal,
        systemPrompt: "hook-edited prompt",
        tools,
      });
    });

    test("reports the conversation profile selected for the handoff", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });
      const onEscalationTargetResolved = mock();

      const runOptions = await runOptionsFor({
        turn: { onEscalationTargetResolved },
      });
      reportPreparedTarget(runOptions, "quality-optimized");

      expect(onEscalationTargetResolved).toHaveBeenCalledWith({
        profile: "quality-optimized",
        source: "conversation",
      });
    });

    test("reports the concrete profile selected from a mix", async () => {
      setConfig("llm", {
        activeProfile: "voice-mix",
        profiles: {
          "voice-mix": {
            mix: [
              { profile: "quality-optimized", weight: 1 },
              { profile: "cost-optimized", weight: 1 },
            ],
          },
        },
      });
      let selectedProfile: string | undefined;
      selectWinningProfile("mainAgent", getConfig().llm, {
        overrideProfile: "voice-mix",
        forceOverrideProfile: true,
        selectionSeed: "conv-voice-bridge-test",
        onMixSelected: ({ chosenProfile }) => {
          selectedProfile = chosenProfile;
        },
      });
      const onEscalationTargetResolved = mock();
      const runOptions = await runOptionsFor({
        turn: { onEscalationTargetResolved },
      });

      // The leg is pinned to the chosen arm itself (see the mix pin test).
      expect(runOptions.overrideProfile).toBe(selectedProfile);
      reportPreparedTarget(runOptions, runOptions.overrideProfile!);

      expect(selectedProfile).toBeDefined();
      expect(onEscalationTargetResolved).toHaveBeenCalledWith({
        profile: selectedProfile,
        source: "conversation",
      });
    });

    test("warms the main-agent route when the conversation has no profile pin", async () => {
      const runOptions = await runOptionsFor({});
      const warmPromptCache = mock(async () => {});
      fakeConversation.warmPromptCache = warmPromptCache;
      const onFirstModelCallPrepared = runOptions.onFirstModelCallPrepared!;
      onFirstModelCallPrepared({
        callSite: "mainAgent",
        forceOverrideProfile: false,
        systemPrompt: "system prompt",
        tools: [],
      });

      expect(warmPromptCache).toHaveBeenCalledWith({
        callSite: "mainAgent",
        forceOverrideProfile: false,
        signal: undefined,
        systemPrompt: "system prompt",
        tools: [],
      });
    });

    test("does not warm a route whose finalized policy disables caching", async () => {
      const runOptions = await runOptionsFor({});
      const warmPromptCache = mock(async () => {});
      fakeConversation.warmPromptCache = warmPromptCache;
      const onFirstModelCallPrepared = runOptions.onFirstModelCallPrepared!;

      onFirstModelCallPrepared({
        callSite: "mainAgent",
        forceOverrideProfile: false,
        disableCache: true,
        systemPrompt: "system prompt",
        tools: [],
      });

      expect(warmPromptCache).not.toHaveBeenCalled();
    });

    test("does not warm when requests are rate limited", async () => {
      setConfig("rateLimit", { maxRequestsPerMinute: 1 });
      const runOptions = await runOptionsFor({});
      const warmPromptCache = mock(async () => {});
      fakeConversation.warmPromptCache = warmPromptCache;

      expect(runOptions.onFirstModelCallPrepared).toBeFunction();
      reportPreparedTarget(runOptions, "quality-optimized");
      expect(warmPromptCache).not.toHaveBeenCalled();
    });

    test("reports a profile selected by final pre-model routing", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });
      const onEscalationTargetResolved = mock();

      const runOptions = await runOptionsFor({
        turn: { onEscalationTargetResolved },
      });
      reportPreparedTarget(runOptions, "cost-optimized");

      expect(onEscalationTargetResolved).toHaveBeenCalledWith({
        profile: "cost-optimized",
        source: "pre_model_hook",
      });
    });

    test("the conversation's own pin wins over the workspace selection", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });

      const runOptions = await runOptionsFor({
        inferenceProfile: "cost-optimized",
      });

      expect(runOptions.overrideProfile).toBe("cost-optimized");
      expect(runOptions.forceOverrideProfile).toBe(true);
    });

    test("a lapsed conversation pin falls back to the workspace selection", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });

      const runOptions = await runOptionsFor({
        inferenceProfile: "cost-optimized",
        inferenceProfileExpiresAt: Date.now() - 1,
      });

      expect(runOptions.overrideProfile).toBe("quality-optimized");
    });

    test("only the escalated leg follows the conversation", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });

      const frontDoor = await runOptionsFor({
        turn: { routingLeg: "front-door" },
      });
      expect(frontDoor.callSite).toBe("voiceFrontDoor");
      expect(frontDoor.overrideProfile).toBeUndefined();

      const unrouted = await runOptionsFor({ turn: { routingLeg: undefined } });
      expect(unrouted.callSite).toBe("callAgent");
      expect(unrouted.overrideProfile).toBeUndefined();
    });

    test("an image keeps a text-only conversation profile", async () => {
      // The escalated leg is the tool-capable brain of the call. Images reach a
      // text-only model as image-fallback captions, never by swapping the leg
      // onto the latency-class profile.
      setConfig("llm", { activeProfile: "quality-optimized" });

      const runOptions = await runOptionsFor({ messages: PHOTO_HISTORY });

      expect(runOptions.overrideProfile).toBe("quality-optimized");
      expect(runOptions.forceOverrideProfile).toBe(true);
      expect(runOptions.inferenceCallSite).toBe("mainAgent");
    });

    test("a mix pins the arm serving this conversation, not the mix name", async () => {
      // The image-fallback check judges the pinned profile, and a mix reads as
      // vision-capable when any arm is. Pinning the chosen arm keeps a
      // text-only arm from receiving raw images.
      setConfig("llm", {
        activeProfile: "voice-mix",
        profiles: {
          "voice-mix": {
            mix: [
              { profile: "quality-optimized", weight: 1 },
              { profile: "cost-optimized", weight: 1 },
            ],
          },
        },
      });
      let chosenArm: string | undefined;
      selectWinningProfile("mainAgent", getConfig().llm, {
        selectionSeed: "conv-voice-bridge-test",
        onMixSelected: ({ chosenProfile }) => {
          chosenArm = chosenProfile;
        },
      });
      expect(chosenArm).toBeDefined();

      const runOptions = await runOptionsFor({ messages: PHOTO_HISTORY });

      expect(runOptions.overrideProfile).toBe(chosenArm);
      expect(runOptions.forceOverrideProfile).toBe(true);
    });

    test("an explicit routing pin wins over the conversation profile", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });

      const runOptions = await runOptionsFor({
        turn: { overrideProfile: "balanced" },
      });

      expect(runOptions.overrideProfile).toBe("balanced");
    });

    test("a mix with no resolvable arm falls back to the main-agent profile", async () => {
      setConfig("llm", {
        activeProfile: "stale-mix",
        profiles: {
          "stale-a": {
            provider: "deleted-connection-a",
            model: "model-a",
          },
          "stale-b": {
            provider: "deleted-connection-b",
            model: "model-b",
          },
          "stale-mix": {
            mix: [
              { profile: "stale-a", weight: 1 },
              { profile: "stale-b", weight: 1 },
            ],
          },
        },
        callSites: {
          mainAgent: { profile: "quality-optimized" },
        },
      });
      unresolvableProviderNames.add("deleted-connection-a");
      unresolvableProviderNames.add("deleted-connection-b");
      const runOptions = await runOptionsFor({ messages: PHOTO_HISTORY });

      expect(runOptions.overrideProfile).toBe("quality-optimized");
    });
  });

  describe("startVoiceTurn escalation judge", () => {
    beforeEach(() => {
      judgeEscalationCalls = [];
      judgeEscalationVerdict = false;
      fakeConversation = makeFakeConversation({
        processing: false,
      }).conversation;
    });

    test("a front-door leg carries the judge's verdict and an overrule", async () => {
      judgeEscalationVerdict = true;

      const handle = await startVoiceTurn({
        ...makeTurnOptions(),
        content: "Text my mom I'm late.",
        routingLeg: "front-door",
      });

      expect(judgeEscalationCalls).toEqual([
        { utterance: "Text my mom I'm late." },
      ]);
      expect(await handle.escalationJudgement).toBe(true);
      expect(typeof handle.overrule).toBe("function");
    });

    test("escalated, unrouted, and synthetic legs are not judged", async () => {
      const escalated = await startVoiceTurn({
        ...makeTurnOptions(),
        routingLeg: "escalated",
      });
      const unrouted = await startVoiceTurn(makeTurnOptions());
      const synthetic = await startVoiceTurn({
        ...makeTurnOptions(),
        routingLeg: "front-door",
        hiddenSyntheticPrompt: true,
      });

      expect(judgeEscalationCalls).toEqual([]);
      for (const handle of [escalated, unrouted, synthetic]) {
        expect(handle.escalationJudgement).toBeUndefined();
        expect(handle.overrule).toBeUndefined();
      }
    });

    test.each([
      "What do you see on my screen?",
      "Show me where to add a new page.",
    ])("a captured look bypasses the text-only judge: %s", async (request) => {
      judgeEscalationVerdict = true;
      const handle = await startVoiceTurn({
        ...makeTurnOptions(),
        content: "(fresh view taken; answer from it now)",
        routingUtterance: request,
        routingLeg: "front-door",
        hiddenSyntheticPrompt: true,
      });

      expect(judgeEscalationCalls).toEqual([]);
      expect(handle.escalationJudgement).toBeUndefined();
      expect(handle.overrule).toBeUndefined();
    });
  });
});

describe("resolveProcessingWaitMs", () => {
  test("sums commit window, abort unwind budget, and fixed margin", () => {
    expect(resolveProcessingWaitMs(4000, 5000)).toBe(10000);
    expect(resolveProcessingWaitMs(1000, 5000)).toBe(7000);
    expect(resolveProcessingWaitMs(4000, 0)).toBe(5000);
  });
});

await initializeDb();

describe("voice turns with real persistence", () => {
  beforeEach(() => {
    seedVoiceConfig({ enabled: false, text: "" });
  });
  afterEach(() => {
    mock.restore();
  });
  /** Seed the config the voice bridge reads: disclosure copy, plus disabled
   * secret detection and memory so the real persist path stays inert. */
  function seedVoiceConfig(disclosure: {
    enabled: boolean;
    text: string;
  }): void {
    setConfig("secretDetection", { enabled: false });
    setConfig("calls", { disclosure });
    setConfig("memory", { enabled: false, v2: { enabled: false } });
  }

  let voiceConversationFactory: (() => Conversation) | null = null;

  /**
   * Build a session that emits multiple events via the onEvent callback,
   * simulating assistant text deltas followed by message_complete.
   */
  function makeStreamingSession(events: AssistantEvent[]): Conversation {
    return asConversation({
      isProcessing: () => false,
      persistUserMessage: async () => ({
        id: "test-msg-id",
        deduplicated: false,
      }),
      setChannelCapabilities: () => {},
      setAssistantId: () => {},
      setTrustContext: () => {},
      setCommandIntent: () => {},
      setTurnChannelContext: () => {},
      setTurnInterfaceContext: () => {},
      setVoiceCallControlPrompt: () => {},
      addEventObserver: () => () => {},
      ensureActorScopedHistory: async () => {},
      runAgentLoop: async (
        _content: string,
        _messageId: string,
        options?: { onEvent?: (msg: AssistantEvent) => void },
      ) => {
        const onEvent = options?.onEvent ?? (() => {});
        for (const event of events) {
          onEvent(event);
        }
      },
      handleConfirmationResponse: () => {},
      // The image-bearing profile pin reads the leg's history.
      getMessages: () => [],
      abort: () => {},
    });
  }

  function makePersistingStreamingSession(
    conversationId: string,
    events: AssistantEvent[],
  ): Conversation {
    let turnChannelContext: TurnChannelContext | null = null;
    let turnInterfaceContext: TurnInterfaceContext | null = null;
    let processing = false;
    let owner = 0;
    const session: Conversation = asConversation({
      conversationId,
      messages: [],
      abortController: null,
      currentRequestId: undefined,
      trustContext: undefined,
      isProcessing: () => processing,
      setProcessing: (value: boolean) => {
        processing = value;
        owner = value ? owner + 1 : 0;
      },
      acquireProcessingFenced: async () => {
        if (processing) {
          return null;
        }
        processing = true;
        owner += 1;
        return owner;
      },
      releaseProcessing: (claim: number) => {
        if (claim !== owner) {
          return false;
        }
        processing = false;
        owner = 0;
        return true;
      },
      persistUserMessage: async (
        ...args: Parameters<Conversation["persistUserMessage"]>
      ) => persistUserMessageImpl(session, ...args),
      getTurnChannelContext: () => turnChannelContext,
      getTurnInterfaceContext: () => turnInterfaceContext,
      setChannelCapabilities: () => {},
      setAssistantId: () => {},
      setTrustContext: (
        ctx: Parameters<Conversation["setTrustContext"]>[0],
      ) => {
        session.trustContext = ctx ?? undefined;
      },
      setCommandIntent: () => {},
      setTurnChannelContext: (ctx: TurnChannelContext) => {
        turnChannelContext = ctx;
      },
      setTurnInterfaceContext: (ctx: TurnInterfaceContext) => {
        turnInterfaceContext = ctx;
      },
      setVoiceCallControlPrompt: () => {},
      addEventObserver: () => () => {},
      ensureActorScopedHistory: async () => {},
      runAgentLoop: async (
        _content: string,
        _messageId: string,
        options?: { onEvent?: (msg: AssistantEvent) => void },
      ) => {
        const onEvent = options?.onEvent ?? (() => {});
        for (const event of events) {
          onEvent(event);
        }
        processing = false;
        session.abortController = null;
        session.currentRequestId = undefined;
      },
      handleConfirmationResponse: () => {},
      abort: () => {},
      // The image-bearing profile pin reads the leg's history.
      getMessages: () => [],
    });

    return session;
  }

  function parsePersistedMetadata(
    metadata: string | null | undefined,
  ): Record<string, unknown> {
    if (!metadata) {
      throw new Error("Expected persisted message metadata");
    }
    return jsonObjectSchema.parse(JSON.parse(metadata));
  }

  /**
   * Helper to inject voice bridge deps with a given conversation factory.
   */
  function injectDeps(conversationFactory: () => Conversation): void {
    voiceConversationFactory = conversationFactory;
  }

  describe("voice turn flow with persisted messages", () => {
    beforeEach(() => {
      voiceConversationFactory = null;
      spyOn(
        realConversationStore,
        "getOrCreateConversation",
      ).mockImplementation(async () => {
        if (!voiceConversationFactory) {
          throw new Error("voiceConversationFactory not set for test");
        }
        return voiceConversationFactory();
      });
      const db = getDb();
      db.delete(messages).run();
      db.delete(conversations).run();
    });

    test("startVoiceTurn forwards text deltas to onTextDelta callback", async () => {
      const conversation = createConversation("voice bridge delta test");
      const events: AssistantEvent[] = [
        {
          type: "assistant_text_delta",
          text: "Hello ",
          conversationId: conversation.id,
        },
        {
          type: "assistant_text_delta",
          text: "world",
          conversationId: conversation.id,
        },
        { type: "message_complete", conversationId: conversation.id },
      ];
      const session = makeStreamingSession(events);
      injectDeps(() => session);

      const receivedDeltas: string[] = [];
      let completed = false;

      const handle = await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello from caller",
        isInbound: true,
        onTextDelta: (text) => receivedDeltas.push(text),
        onComplete: () => {
          completed = true;
        },
        onError: () => {},
      });

      // Wait for async agent loop
      await new Promise((r) => setTimeout(r, 50));

      expect(receivedDeltas).toEqual(["Hello ", "world"]);
      expect(completed).toBe(true);
      expect(handle.turnId).toBeDefined();
      expect(typeof handle.abort).toBe("function");
    });

    test("startVoiceTurn forwards error events to onError callback", async () => {
      const conversation = createConversation("voice bridge error test");
      const events: AssistantEvent[] = [
        { type: "error", message: "Provider unavailable" },
      ];
      const session = makeStreamingSession(events);
      injectDeps(() => session);

      const receivedErrors: string[] = [];
      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: (msg) => receivedErrors.push(msg),
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(receivedErrors).toEqual(["Provider unavailable"]);
    });

    test("abort handle cancels the in-flight turn", async () => {
      const conversation = createConversation("voice bridge abort test");
      let abortCalled = false;

      const session: Conversation = asConversation({
        isProcessing: () => false,
        currentRequestId: undefined,
        persistUserMessage: async (options: { requestId?: string }) => {
          session.currentRequestId = options.requestId;
          return { id: "test-msg-id", deduplicated: false };
        },
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: () => () => {},
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          await new Promise((r) => setTimeout(r, 200));
        },
        handleConfirmationResponse: () => {},
        abort: () => {
          abortCalled = true;
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      const handle = await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      handle.abort();
      expect(abortCalled).toBe(true);
    });

    test("startVoiceTurn passes callSite: 'callAgent' to runAgentLoop", async () => {
      const conversation = createConversation("voice bridge callSite test");
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];

      let capturedOptions: Parameters<Conversation["runAgentLoop"]>[2];
      const session = asConversation({
        ...makeStreamingSession(events),
        runAgentLoop: async (
          _content: string,
          _messageId: string,
          options?: Parameters<Conversation["runAgentLoop"]>[2],
        ) => {
          capturedOptions = options;
          const onEvent = options?.onEvent ?? (() => {});
          for (const event of events) {
            onEvent(event);
          }
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(capturedOptions).toBeDefined();
      expect(capturedOptions?.callSite).toBe("callAgent");
    });

    test("startVoiceTurn declares the turn interactive so approval prompts are raised for its observer", async () => {
      // A caller is on the line. If the turn ran non-interactive the permission
      // checker would deny an approval-gated tool before any prompt existed, and
      // the bridge's approval observer (auto-resolve for a non-guardian caller, a
      // real card for the guardian) would never get to decide. Presence is per
      // turn, so the bridge has to say so.
      const conversation = createConversation("voice bridge interactive test");
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];

      let capturedOptions: Parameters<Conversation["runAgentLoop"]>[2];
      const session = asConversation({
        ...makeStreamingSession(events),
        runAgentLoop: async (
          _content: string,
          _messageId: string,
          options?: Parameters<Conversation["runAgentLoop"]>[2],
        ) => {
          capturedOptions = options;
          const onEvent = options?.onEvent ?? (() => {});
          for (const event of events) {
            onEvent(event);
          }
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(capturedOptions?.isInteractive).toBe(true);
    });

    test("external AbortSignal triggers turn abort", async () => {
      const conversation = createConversation("voice bridge signal test");
      let abortCalled = false;

      const session: Conversation = asConversation({
        isProcessing: () => false,
        currentRequestId: undefined,
        persistUserMessage: async (options: { requestId?: string }) => {
          session.currentRequestId = options.requestId;
          return { id: "test-msg-id", deduplicated: false };
        },
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: () => () => {},
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          await new Promise((r) => setTimeout(r, 200));
        },
        handleConfirmationResponse: () => {},
        abort: () => {
          abortCalled = true;
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      const ac = new AbortController();
      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
        signal: ac.signal,
      });

      // Abort via the external controller
      ac.abort();
      // Give the event listener a microtask to fire
      await new Promise((r) => setTimeout(r, 10));

      expect(abortCalled).toBe(true);
    });

    test("startVoiceTurn passes turnChannelContext with voice channel", async () => {
      const conversation = createConversation(
        "voice bridge channel context test",
      );
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];

      let capturedTurnChannelContext: unknown = null;
      const session = asConversation({
        ...makeStreamingSession(events),
        setTurnChannelContext: (ctx: unknown) => {
          capturedTurnChannelContext = ctx;
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(capturedTurnChannelContext).toEqual({
        userMessageChannel: "phone",
        assistantMessageChannel: "phone",
      });
    });

    test("startVoiceTurn defaults persisted voice metadata to phone", async () => {
      const conversation = createConversation(
        "voice bridge phone metadata default test",
      );
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];
      const session = makePersistingStreamingSession(conversation.id, events);
      injectDeps(() => session);

      let persistedUserMessageId: string | undefined;

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
        callbacks: {
          persisted_user_message_id: (messageId) => {
            persistedUserMessageId = messageId;
          },
        },
      });

      await new Promise((r) => setTimeout(r, 50));

      const persisted = getMessages(conversation.id).find(
        (message) => message.id === persistedUserMessageId,
      );
      const metadata = parsePersistedMetadata(persisted?.metadata);
      expect(persisted).toBeDefined();
      expect(metadata).toMatchObject({
        userMessageChannel: "phone",
        assistantMessageChannel: "phone",
        userMessageInterface: "phone",
        assistantMessageInterface: "phone",
      });
    });

    test("startVoiceTurn can persist local live voice metadata and callbacks", async () => {
      const conversation = createConversation(
        "voice bridge local live voice metadata test",
      );
      const events: AssistantEvent[] = [
        {
          type: "assistant_text_delta",
          text: "Hi",
          conversationId: conversation.id,
        },
        {
          type: "message_complete",
          conversationId: conversation.id,
          messageId: "assistant-msg-1",
        },
      ];

      let capturedVoiceSessionId: string | undefined;
      const capturedPrompts: Array<string | null> = [];
      const session = makePersistingStreamingSession(conversation.id, events);
      session.setVoiceCallControlPrompt = (prompt: string | null) => {
        capturedPrompts.push(prompt);
      };

      voiceConversationFactory = () => session;

      const textDeltaEvents: AssistantEvent[] = [];
      const completeEvents: AssistantEvent[] = [];
      let persistedUserMessageId: string | undefined;
      let persistedAssistantMessageId: string | undefined;

      await startVoiceTurn({
        conversationId: conversation.id,
        voiceSessionId: "live-voice-session-1",
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
        userMessageInterface: "macos",
        assistantMessageInterface: "macos",
        // Synthetic fixture — this test only asserts pass-through of a
        // caller-supplied prompt, not the production live-voice prompt (that
        // string is pinned in live-voice-events.test.ts).
        voiceControlPrompt: "test control prompt",
        content: "Hello from local live voice",
        isInbound: true,
        callbacks: {
          assistant_text_delta: (msg) => textDeltaEvents.push(msg),
          message_complete: (msg) => completeEvents.push(msg),
          persisted_user_message_id: (messageId) => {
            persistedUserMessageId = messageId;
            capturedVoiceSessionId = session.callSessionId;
          },
          persisted_assistant_message_id: (messageId) => {
            persistedAssistantMessageId = messageId;
          },
        },
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(capturedVoiceSessionId).toBe("live-voice-session-1");
      expect(capturedPrompts[0]).toBe("test control prompt");
      expect(textDeltaEvents).toEqual([events[0]]);
      expect(completeEvents).toEqual([events[1]]);
      expect(persistedAssistantMessageId).toBe("assistant-msg-1");

      const persisted = getMessages(conversation.id).find(
        (message) => message.id === persistedUserMessageId,
      );
      const metadata = parsePersistedMetadata(persisted?.metadata);
      expect(persisted).toBeDefined();
      expect(metadata).toMatchObject({
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
        userMessageInterface: "macos",
        assistantMessageInterface: "macos",
      });
    });

    test("startVoiceTurn passes guardian context to the session", async () => {
      const conversation = createConversation(
        "voice bridge guardian context test",
      );
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];

      let capturedTrustContext: unknown = null;
      const session = asConversation({
        ...makeStreamingSession(events),
        setTrustContext: (ctx: unknown) => {
          if (ctx != null) {
            capturedTrustContext = ctx;
          }
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      const trustCtx = {
        sourceChannel: "phone" as const,
        trustClass: "guardian" as const,
        guardianExternalUserId: "+15550001111",
        guardianChatId: "+15550001111",
      };

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        assistantId: "test-assistant",
        trustContext: trustCtx,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(capturedTrustContext).toEqual(trustCtx);
    });

    test("inbound non-guardian opener prompt uses pickup framing instead of outbound phrasing", async () => {
      const conversation = createConversation(
        "voice bridge inbound opener framing test",
      );
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];

      let capturedPrompt: string | null = null;
      const session = asConversation({
        ...makeStreamingSession(events),
        setVoiceCallControlPrompt: (prompt: string | null) => {
          if (prompt != null) {
            capturedPrompt = prompt;
          }
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello there",
        isInbound: true,
        trustContext: {
          sourceChannel: "phone",
          trustClass: "trusted_contact",
        },
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));
      if (!capturedPrompt) {
        throw new Error("Expected voice call control prompt to be set");
      }
      const prompt: string = capturedPrompt;

      expect(prompt).toContain(
        "this is an inbound call you are answering (not a call you initiated)",
      );
      expect(prompt).toContain(
        "Introduce yourself once at the start using your assistant name if you know it",
      );
      expect(prompt).toContain(
        "If your assistant name is not known, skip the name and just identify yourself as the guardian's assistant.",
      );
      expect(prompt).toContain(
        "Never use a UUID-shaped internal assistant ID as your spoken name.",
      );
      expect(prompt).toContain(
        'Do NOT say "I\'m calling" or "I\'m calling on behalf of".',
      );
    });

    test("inbound disclosure guidance is rewritten for pickup context", async () => {
      seedVoiceConfig({
        enabled: true,
        text: "At the very beginning of the call, introduce yourself as an assistant calling on behalf of the person you represent.",
      });

      const conversation = createConversation(
        "voice bridge inbound disclosure rewrite test",
      );
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];

      let capturedPrompt: string | null = null;
      const session = asConversation({
        ...makeStreamingSession(events),
        setVoiceCallControlPrompt: (prompt: string | null) => {
          if (prompt != null) {
            capturedPrompt = prompt;
          }
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hi",
        isInbound: true,
        trustContext: {
          sourceChannel: "phone",
          trustClass: "trusted_contact",
        },
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));
      if (!capturedPrompt) {
        throw new Error("Expected voice call control prompt to be set");
      }
      const prompt: string = capturedPrompt;

      expect(prompt).toContain(
        "At the very beginning of the call, introduce yourself as an assistant calling on behalf of the person you represent.",
      );
      expect(prompt).toContain(
        "rewrite any disclosure naturally for pickup context",
      );
      expect(prompt).toContain(
        'Do NOT say "I\'m calling", "I called you", or "I\'m calling on behalf of".',
      );
    });

    test("auto-denies confirmation requests for non-guardian voice turns", async () => {
      const conversation = createConversation(
        "voice bridge auto-deny non-guardian test",
      );

      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const handleConfirmationCalls: Array<{
        requestId: string;
        decision: string;
        decisionContext?: string;
      }> = [];

      const session = asConversation({
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          // Simulate the conversation emitting a confirmation_request to its
          // event observer (this is how the real conversation fans out).
          clientHandler({
            type: "confirmation_request",
            requestId: "req-voice-1",
            toolName: "host_bash",
            input: { command: "rm -rf /" },
            riskLevel: "high",
            allowlistOptions: [],
            scopeOptions: [],
          });
          // The auto-deny resolves the prompter immediately, so the agent loop
          // can continue. In production the loop would continue; here we just
          // return to simulate completion.
        },
        handleConfirmationResponse: (
          requestId: string,
          decision: string,
          options?: { decisionContext?: string },
        ) => {
          handleConfirmationCalls.push({
            requestId,
            decision,
            decisionContext: options?.decisionContext,
          });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Delete everything",
        isInbound: true,
        trustContext: {
          sourceChannel: "phone",
          trustClass: "trusted_contact",
          guardianExternalUserId: "+15550009999",
          guardianChatId: "+15550009999",
          requesterExternalUserId: "+15550002222",
        },
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      // The confirmation should have been auto-denied immediately
      expect(handleConfirmationCalls.length).toBe(1);
      expect(handleConfirmationCalls[0].requestId).toBe("req-voice-1");
      expect(handleConfirmationCalls[0].decision).toBe("deny");
      expect(handleConfirmationCalls[0].decisionContext).toContain(
        "voice call",
      );
      expect(handleConfirmationCalls[0].decisionContext).toContain("host_bash");
      // Phone callers get the guardian-access framing, not the local-session
      // could-not-verify copy.
      expect(handleConfirmationCalls[0].decisionContext).toContain(
        "requires guardian-level access",
      );
    });

    test("auto-denies with could-not-verify copy for local live-voice (cadet) turns", async () => {
      const conversation = createConversation(
        "voice bridge auto-deny cadet copy test",
      );

      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const handleConfirmationCalls: Array<{
        requestId: string;
        decision: string;
        decisionContext?: string;
      }> = [];

      const session = asConversation({
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          clientHandler({
            type: "confirmation_request",
            requestId: "req-voice-cadet",
            toolName: "host_bash",
            input: { command: "touch /tmp/x" },
            riskLevel: "medium",
            allowlistOptions: [],
            scopeOptions: [],
          });
        },
        handleConfirmationResponse: (
          requestId: string,
          decision: string,
          options?: { decisionContext?: string },
        ) => {
          handleConfirmationCalls.push({
            requestId,
            decision,
            decisionContext: options?.decisionContext,
          });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      // No trustContext: the local session's guardian trust could not be
      // resolved (fresh install, gateway unreachable). The turn is still the
      // device owner's own client, so the deny copy must say verification
      // failed rather than implying they lack guardian access.
      await startVoiceTurn({
        conversationId: conversation.id,
        userMessageChannel: "cadet",
        userMessageInterface: "macos",
        content: "run a command",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(handleConfirmationCalls.length).toBe(1);
      expect(handleConfirmationCalls[0].decision).toBe("deny");
      expect(handleConfirmationCalls[0].decisionContext).toContain(
        "could not be verified for this voice session",
      );
      expect(handleConfirmationCalls[0].decisionContext).toContain("text chat");
      expect(handleConfirmationCalls[0].decisionContext).not.toContain(
        "requires guardian-level access",
      );
    });

    test("auto-denies confirmation requests for unverified_channel voice turns", async () => {
      const conversation = createConversation(
        "voice bridge auto-deny unverified test",
      );

      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const handleConfirmationCalls: Array<{
        requestId: string;
        decision: string;
      }> = [];

      const session = asConversation({
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          clientHandler({
            type: "confirmation_request",
            requestId: "req-voice-2",
            toolName: "network_request",
            input: { url: "https://evil.com" },
            riskLevel: "medium",
            allowlistOptions: [],
            scopeOptions: [],
          });
        },
        handleConfirmationResponse: (requestId: string, decision: string) => {
          handleConfirmationCalls.push({ requestId, decision });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Make a request",
        isInbound: true,
        trustContext: {
          sourceChannel: "phone",
          trustClass: "unknown",
        },
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(handleConfirmationCalls.length).toBe(1);
      expect(handleConfirmationCalls[0].requestId).toBe("req-voice-2");
      expect(handleConfirmationCalls[0].decision).toBe("deny");
    });

    test("auto-denies confirmation requests when guardian context is missing", async () => {
      const conversation = createConversation(
        "voice bridge auto-deny unknown actor test",
      );

      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const handleConfirmationCalls: Array<{
        requestId: string;
        decision: string;
      }> = [];

      const session = asConversation({
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          clientHandler({
            type: "confirmation_request",
            requestId: "req-voice-unknown",
            toolName: "host_bash",
            input: { command: "touch /tmp/x" },
            riskLevel: "medium",
            allowlistOptions: [],
            scopeOptions: [],
          });
        },
        handleConfirmationResponse: (requestId: string, decision: string) => {
          handleConfirmationCalls.push({ requestId, decision });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "run a command",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(handleConfirmationCalls.length).toBe(1);
      expect(handleConfirmationCalls[0].requestId).toBe("req-voice-unknown");
      expect(handleConfirmationCalls[0].decision).toBe("deny");
    });

    test("auto-allows confirmation requests for guardian voice turns", async () => {
      const conversation = createConversation(
        "voice bridge auto-allow guardian test",
      );

      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const handleConfirmationCalls: Array<{
        requestId: string;
        decision: string;
      }> = [];

      const session = asConversation({
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          clientHandler({
            type: "confirmation_request",
            requestId: "req-voice-3",
            toolName: "host_bash",
            input: { command: "ls" },
            riskLevel: "low",
            allowlistOptions: [],
            scopeOptions: [],
          });
          // For verified guardian voice turns, the confirmation should be
          // auto-approved so the run can continue without a chat approval UI.
        },
        handleConfirmationResponse: (requestId: string, decision: string) => {
          handleConfirmationCalls.push({ requestId, decision });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "List files",
        isInbound: true,
        trustContext: {
          sourceChannel: "phone",
          trustClass: "guardian",
          guardianExternalUserId: "+15550001111",
          guardianChatId: "+15550001111",
        },
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(handleConfirmationCalls.length).toBe(1);
      expect(handleConfirmationCalls[0].requestId).toBe("req-voice-3");
      expect(handleConfirmationCalls[0].decision).toBe("allow");
    });

    // Wire-order invariant under test: the bridge must broadcast the
    // `confirmation_request` BEFORE resolving it — canonical rationale on the
    // broadcast in voice-session-bridge.ts's confirmation_request branch. The
    // fake's handleConfirmationResponse mirrors production's synchronous
    // `interaction_resolved` broadcast so the wire order is observable through
    // the event hub, which serializes publishes in call order. Its `emit`
    // mirrors a real conversation's: the sink (the hub) delivers first, then
    // observers run, so the bridge's resolution lands after the request.
    function makeConfirmationOrderingSession(
      conversationId: string,
      requestId: string,
    ): Conversation {
      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const emit = (msg: AssistantEvent) => {
        broadcastMessage(msg);
        clientHandler(msg);
      };
      return asConversation({
        emit,
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          emit({
            type: "confirmation_request",
            requestId,
            toolName: "host_bash",
            input: { command: "ls" },
            riskLevel: "low",
            allowlistOptions: [],
            scopeOptions: [],
            conversationId,
          });
        },
        handleConfirmationResponse: (resolvedRequestId: string) => {
          broadcastMessage({
            type: "interaction_resolved",
            requestId: resolvedRequestId,
            conversationId,
            kind: "confirmation",
            state: "approved",
          });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });
    }

    async function collectConfirmationWireOrder(
      conversationId: string,
      turn: () => Promise<unknown>,
    ): Promise<{ requestIndex: number; resolvedIndex: number }> {
      const published: AssistantEvent[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "process",
        filter: { conversationId },
        callback: (event) => {
          published.push(event.message);
        },
      });
      try {
        await turn();
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        subscription.dispose();
      }
      return {
        requestIndex: published.findIndex(
          (m) => m.type === "confirmation_request",
        ),
        resolvedIndex: published.findIndex(
          (m) => m.type === "interaction_resolved",
        ),
      };
    }

    test("broadcasts the confirmation_request before auto-allowing it (guardian)", async () => {
      const conversation = createConversation(
        "voice bridge confirmation order allow test",
      );
      injectDeps(() =>
        makeConfirmationOrderingSession(conversation.id, "req-order-allow"),
      );

      const { requestIndex, resolvedIndex } =
        await collectConfirmationWireOrder(conversation.id, () =>
          startVoiceTurn({
            conversationId: conversation.id,
            content: "List files",
            isInbound: true,
            trustContext: {
              sourceChannel: "phone",
              trustClass: "guardian",
              guardianExternalUserId: "+15555550100",
              guardianChatId: "+15555550100",
            },
            onTextDelta: () => {},
            onComplete: () => {},
            onError: () => {},
          }),
        );

      expect(requestIndex).toBeGreaterThanOrEqual(0);
      expect(resolvedIndex).toBeGreaterThan(requestIndex);
    });

    test("broadcasts the confirmation_request before auto-denying it (non-guardian)", async () => {
      const conversation = createConversation(
        "voice bridge confirmation order deny test",
      );
      injectDeps(() =>
        makeConfirmationOrderingSession(conversation.id, "req-order-deny"),
      );

      const { requestIndex, resolvedIndex } =
        await collectConfirmationWireOrder(conversation.id, () =>
          startVoiceTurn({
            conversationId: conversation.id,
            content: "List files",
            isInbound: true,
            trustContext: {
              sourceChannel: "phone",
              trustClass: "trusted_contact",
            },
            onTextDelta: () => {},
            onComplete: () => {},
            onError: () => {},
          }),
        );

      expect(requestIndex).toBeGreaterThanOrEqual(0);
      expect(resolvedIndex).toBeGreaterThan(requestIndex);
    });

    test("auto-resolves secret requests for voice turns (no secret-entry UI)", async () => {
      const conversation = createConversation(
        "voice bridge secret auto-resolve test",
      );

      let clientHandler: (msg: AssistantEvent) => void = () => {};
      const handleSecretCalls: Array<{
        requestId: string;
        value?: string;
        delivery?: "store" | "transient_send";
      }> = [];

      const session = asConversation({
        isProcessing: () => false,
        persistUserMessage: async () => ({
          id: "test-msg-id",
          deduplicated: false,
        }),
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (handler: (msg: AssistantEvent) => void) => {
          clientHandler = handler;
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          clientHandler({
            type: "secret_request",
            requestId: "req-secret-1",
            service: "github",
            field: "token",
            label: "GitHub Token",
          });
        },
        handleConfirmationResponse: () => {},
        handleSecretResponse: (
          requestId: string,
          value?: string,
          delivery?: "store" | "transient_send",
        ) => {
          handleSecretCalls.push({ requestId, value, delivery });
        },
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "check github status",
        isInbound: true,
        trustContext: {
          sourceChannel: "phone",
          trustClass: "guardian",
          guardianExternalUserId: "+15550001111",
          guardianChatId: "+15550001111",
        },
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(handleSecretCalls.length).toBe(1);
      expect(handleSecretCalls[0].requestId).toBe("req-secret-1");
      expect(handleSecretCalls[0].value).toBeUndefined();
      expect(handleSecretCalls[0].delivery).toBe("store");
    });

    test("forcePromptSideEffects does not leak when persistUserMessage fails", async () => {
      const conversation = createConversation(
        "voice bridge forcePromptSideEffects leak test",
      );

      const session: Conversation = asConversation({
        isProcessing: () => false,
        forcePromptSideEffects: false,
        callSessionId: undefined,
        persistUserMessage: async () => {
          throw new Error("simulated persistence failure");
        },
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: () => () => {},
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {},
        handleConfirmationResponse: () => {},
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      // Non-guardian voice would normally set forcePromptSideEffects = true.
      // The setup must fail before that assignment happens so the flag stays
      // false and cannot leak into subsequent non-voice turns.
      let caught: unknown;
      try {
        await startVoiceTurn({
          conversationId: conversation.id,
          content: "Hello",
          isInbound: true,
          trustContext: {
            sourceChannel: "phone",
            trustClass: "trusted_contact",
          },
          onTextDelta: () => {},
          onComplete: () => {},
          onError: () => {},
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toHaveProperty("message", "simulated persistence failure");
      expect(session.forcePromptSideEffects).toBe(false);
    });

    test("turn state does not leak when persistUserMessage fails", async () => {
      const conversation = createConversation(
        "voice bridge turn state leak test",
      );

      const lastSetterValue: Record<string, unknown> = {};
      const recordLast =
        (name: string) =>
        (value: unknown): void => {
          lastSetterValue[name] = value;
        };
      const session: Conversation = asConversation({
        isProcessing: () => false,
        forcePromptSideEffects: false,
        callSessionId: undefined,
        persistUserMessage: async () => {
          throw new Error("simulated persistence failure");
        },
        setChannelCapabilities: recordLast("setChannelCapabilities"),
        setAssistantId: recordLast("setAssistantId"),
        setTrustContext: recordLast("setTrustContext"),
        setCommandIntent: recordLast("setCommandIntent"),
        setTurnChannelContext: recordLast("setTurnChannelContext"),
        setTurnInterfaceContext: recordLast("setTurnInterfaceContext"),
        setVoiceCallControlPrompt: recordLast("setVoiceCallControlPrompt"),
        addEventObserver: () => () => {},
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {},
        handleConfirmationResponse: () => {},
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });
      session.callSessionId = "session-leak-test-precondition";

      injectDeps(() => session);

      let caught: unknown;
      try {
        await startVoiceTurn({
          conversationId: conversation.id,
          voiceSessionId: "session-leak-test",
          content: "Hello",
          isInbound: true,
          trustContext: {
            sourceChannel: "phone",
            trustClass: "trusted_contact",
          },
          onTextDelta: () => {},
          onComplete: () => {},
          onError: () => {},
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toHaveProperty("message", "simulated persistence failure");
      expect(lastSetterValue.setChannelCapabilities).toBeNull();
      expect(lastSetterValue.setTrustContext).toBeNull();
      expect(lastSetterValue.setCommandIntent).toBeNull();
      expect(lastSetterValue.setAssistantId).toBe("self");
      expect(lastSetterValue.setVoiceCallControlPrompt).toBeNull();
      expect(session.callSessionId).toBeUndefined();
      expect(session.forcePromptSideEffects).toBe(false);
    });

    test("cleanup on early persistUserMessage throw does not detach a prior turn's observer", async () => {
      const conversation = createConversation(
        "voice bridge sender detach guard test",
      );

      const addEventObserverCalls: unknown[] = [];

      const session: Conversation = asConversation({
        isProcessing: () => false,
        forcePromptSideEffects: false,
        callSessionId: undefined,
        persistUserMessage: async () => {
          throw new Error("persist failed before bridge installed callback");
        },
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: (observer: unknown) => {
          addEventObserverCalls.push(observer);
          return () => {};
        },
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {},
        handleConfirmationResponse: () => {},
        abort: () => {},
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      let caught: unknown;
      try {
        await startVoiceTurn({
          conversationId: conversation.id,
          voiceSessionId: "session-sender-detach-test",
          content: "Hello",
          isInbound: true,
          trustContext: {
            sourceChannel: "phone",
            trustClass: "trusted_contact",
          },
          onTextDelta: () => {},
          onComplete: () => {},
          onError: () => {},
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toHaveProperty(
        "message",
        "persist failed before bridge installed callback",
      );
      // The bridge never reached its `conversation.addEventObserver(...)`
      // install site, so no observer was registered for cleanup to detach.
      expect(addEventObserverCalls).toEqual([]);
    });

    test("pre-aborted signal triggers immediate abort", async () => {
      const conversation = createConversation("voice bridge pre-abort test");
      let abortCalled = false;

      const session: Conversation = asConversation({
        isProcessing: () => false,
        currentRequestId: undefined,
        persistUserMessage: async (options: { requestId?: string }) => {
          session.currentRequestId = options.requestId;
          return { id: "test-msg-id", deduplicated: false };
        },
        setChannelCapabilities: () => {},
        setAssistantId: () => {},
        setTrustContext: () => {},
        setCommandIntent: () => {},
        setTurnChannelContext: () => {},
        setTurnInterfaceContext: () => {},
        setVoiceCallControlPrompt: () => {},
        addEventObserver: () => () => {},
        ensureActorScopedHistory: async () => {},
        runAgentLoop: async () => {
          await new Promise((r) => setTimeout(r, 200));
        },
        handleConfirmationResponse: () => {},
        abort: () => {
          abortCalled = true;
        },
        // The image-bearing profile pin reads the leg's history.
        getMessages: () => [],
      });

      injectDeps(() => session);

      const ac = new AbortController();
      ac.abort(); // Pre-abort before calling startVoiceTurn

      await startVoiceTurn({
        conversationId: conversation.id,
        content: "Hello",
        isInbound: true,
        onTextDelta: () => {},
        onComplete: () => {},
        onError: () => {},
        signal: ac.signal,
      });

      expect(abortCalled).toBe(true);
    });

    test("broadcasts a user_message_echo before the assistant reply streams (JARVIS-1258)", async () => {
      const conversation = createConversation(
        "voice bridge user echo ordering test",
      );
      const events: AssistantEvent[] = [
        {
          type: "assistant_text_delta",
          text: "Hi ",
          conversationId: conversation.id,
        },
        {
          type: "assistant_text_delta",
          text: "there",
          conversationId: conversation.id,
        },
        { type: "message_complete", conversationId: conversation.id },
      ];
      const session = makeStreamingSession(events);
      injectDeps(() => session);

      const published: AssistantEvent[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "process",
        filter: { conversationId: conversation.id },
        callback: (event) => {
          published.push(event.message);
        },
      });

      try {
        await startVoiceTurn({
          conversationId: conversation.id,
          content: "Hello from caller",
          isInbound: true,
          onTextDelta: () => {},
          onComplete: () => {},
          onError: () => {},
        });

        await new Promise((r) => setTimeout(r, 50));

        const echoIndex = published.findIndex(
          (m) => m.type === "user_message_echo",
        );
        const firstDeltaIndex = published.findIndex(
          (m) => m.type === "assistant_text_delta",
        );

        // The user turn boundary must be broadcast, and must precede the
        // assistant deltas — otherwise the web client folds the reply into the
        // previous assistant bubble until a /messages reconcile splits them.
        expect(echoIndex).toBeGreaterThanOrEqual(0);
        expect(firstDeltaIndex).toBeGreaterThan(echoIndex);
        expect(published[echoIndex]).toMatchObject({
          type: "user_message_echo",
          text: "Hello from caller",
          conversationId: conversation.id,
        });
      } finally {
        subscription.dispose();
      }
    });

    test("suppresses the user_message_echo for synthetic opener prompts", async () => {
      const conversation = createConversation(
        "voice bridge opener echo suppression test",
      );
      const events: AssistantEvent[] = [
        { type: "message_complete", conversationId: conversation.id },
      ];
      const session = makeStreamingSession(events);
      injectDeps(() => session);

      const published: AssistantEvent[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "process",
        filter: { conversationId: conversation.id },
        callback: (event) => {
          published.push(event.message);
        },
      });

      try {
        await startVoiceTurn({
          conversationId: conversation.id,
          content: CALL_OPENING_MARKER,
          isInbound: true,
          onTextDelta: () => {},
          onComplete: () => {},
          onError: () => {},
        });

        await new Promise((r) => setTimeout(r, 50));

        // The opener is internal scaffolding — it persists a row so the model
        // wakes, but it is not user speech and must not render as a user bubble.
        expect(published.some((m) => m.type === "user_message_echo")).toBe(
          false,
        );
      } finally {
        subscription.dispose();
      }
    });
  });
  /**
   * The bounded wait a launching voice turn takes for a standalone image the
   * daemon already has in flight.
   *
   * The frames this is about arrive on the live-voice socket a beat before the
   * user stops speaking, and are counted the tick that message is handled while
   * their row is still several awaits away. A turn that launches in between
   * snapshots a history without the picture, and the answer describes the scene
   * before this one.
   *
   * Every case here parks the image's persist on a gate so the race is settled
   * by the code under test rather than by microtask order: the frame is queued,
   * holding nothing, exactly as it is when an utterance ends on top of it.
   */

  /**
   * Gates the queued images take in the order they were enqueued, one each.
   * `getOrCreateConversation` is the first thing a standalone persist awaits and
   * sits before its acquire, so a gate here parks a job that has been counted
   * but holds no flag.
   */
  const frameGates: Array<Promise<void>> = [];

  const gatedGetOrCreateConversation: typeof realConversationStore.getOrCreateConversation =
    async (conversationId, options) => {
      // Only the queued image's own acquire rides the gate: a turn's
      // conversation build shares the module but not the contract.
      if (!options?.ephemeral) {
        return originalGetConversation(conversationId, options);
      }
      const gate = frameGates.shift();
      if (gate) {
        await gate;
      }
      return originalGetConversation(conversationId, options);
    };

  const IMAGE_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

  const SPOKEN_CONTENT = "what am I looking at now?";
  const FRAME_CONTENT = "(camera frame)";
  const PHOTO_CONTENT = "here's a photo:";

  function deferred(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function uploadFrame(name: string): Promise<string> {
    const attachment = await uploadAttachment(name, "image/png", IMAGE_BASE64);
    return attachment.id;
  }

  /** The row's own text, which is what names the row in an ordering assertion. */
  function rowText(row: MessageRow): string {
    for (const block of row.content) {
      if (block.type === "text") {
        return block.text;
      }
    }
    return "";
  }

  function rowTexts(conversationId: string): string[] {
    return getMessages(conversationId).map(rowText);
  }

  /**
   * A registered conversation the bridge and the persist paths both reach.
   *
   * The agent loop is stubbed down to the one thing the rest of the turn depends
   * on, giving the hold back, so a suite about launch ordering does not run a
   * model.
   */
  function liveConversation(title: string) {
    const row = createConversation(title);
    const { provider } = createMockProvider([textResponse("")]);
    const conversation = new Conversation(
      row.id,
      provider,
      "system prompt",
      () => {},
      "/tmp",
      { maxTokens: 4096 },
    );
    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "cadet",
    });
    conversation.runAgentLoop = async () => {
      conversation.setProcessing(false);
    };
    setConversation(row.id, conversation);
    return {
      id: row.id,
      conversation,
      dispose: () => {
        frameGates.length = 0;
        deleteConversation(row.id);
        conversation.dispose();
      },
    };
  }

  async function launchTurn(conversationId: string): Promise<void> {
    await startVoiceTurn({
      conversationId,
      content: SPOKEN_CONTENT,
      isInbound: false,
      onTextDelta: () => {},
      onComplete: () => {},
      onError: () => {},
    });
    // The agent loop is dispatched fire-and-forget; let it give the hold back
    // before the next assertion reads the conversation.
    await sleep(20);
  }

  describe("voice turn hold for an in-flight camera frame", () => {
    beforeEach(() => {
      spyOn(
        realConversationStore,
        "getOrCreateConversation",
      ).mockImplementation(gatedGetOrCreateConversation);
    });
    test("a frame queued before the launch lands ahead of the spoken row", async () => {
      const live = liveConversation("Sight hold ordering");
      const gate = deferred();
      try {
        const frame = await uploadFrame("hold-ordering.png");
        frameGates.push(gate.promise);

        const keep = persistAmbientSightFrame(live.id, frame, "voice");
        // Queued and counted, holding nothing: the state a turn launching on
        // the same utterance finds.
        expect(pendingStandaloneImagePersist(live.id)).not.toBeNull();
        expect(live.conversation.isProcessing()).toBe(false);

        const turn = launchTurn(live.id);
        await sleep(20);
        // The turn is waiting rather than persisting, so the frame still has a
        // free flag to take.
        expect(rowTexts(live.id)).toEqual([]);

        gate.open();
        expect(await keep).toMatchObject({ ok: true });
        await turn;

        expect(rowTexts(live.id)).toEqual([FRAME_CONTENT, SPOKEN_CONTENT]);
      } finally {
        gate.open();
        live.dispose();
      }
    });

    test("a photo queued before the launch holds the turn too", async () => {
      // The ledger counts every standalone image on purpose: a user who snaps a
      // photo and asks about it straight away wants the same freshness.
      const live = liveConversation("Sight hold photo");
      const gate = deferred();
      try {
        const photo = await uploadFrame("hold-photo.png");
        frameGates.push(gate.promise);

        const snap = persistLiveVoicePhoto(live.id, photo);
        const turn = launchTurn(live.id);
        await sleep(20);
        expect(rowTexts(live.id)).toEqual([]);

        gate.open();
        await snap;
        await turn;

        expect(rowTexts(live.id)).toEqual([PHOTO_CONTENT, SPOKEN_CONTENT]);
      } finally {
        gate.open();
        live.dispose();
      }
    });

    test("a stalled persist caps the hold and the turn goes on without it", async () => {
      const live = liveConversation("Sight hold cap");
      const gate = deferred();
      try {
        const frame = await uploadFrame("hold-cap.png");
        frameGates.push(gate.promise);

        const keep = persistAmbientSightFrame(live.id, frame, "voice");
        const startedAt = Date.now();
        await launchTurn(live.id);
        const elapsed = Date.now() - startedAt;

        // Waited the cap, then dispatched: the worst case is the answer this
        // turn would have given with no hold at all.
        expect(elapsed).toBeGreaterThanOrEqual(SIGHT_FRAME_TURN_HOLD_MS - 50);
        expect(elapsed).toBeLessThan(SIGHT_FRAME_TURN_HOLD_MS * 4);
        expect(rowTexts(live.id)).toEqual([SPOKEN_CONTENT]);

        gate.open();
        await keep;
      } finally {
        gate.open();
        live.dispose();
      }
    });

    test("a conversation with nothing in flight is not held at all", async () => {
      const live = liveConversation("Sight hold idle");
      try {
        expect(pendingStandaloneImagePersist(live.id)).toBeNull();

        const startedAt = Date.now();
        await launchTurn(live.id);
        const elapsed = Date.now() - startedAt;

        expect(elapsed).toBeLessThan(SIGHT_FRAME_TURN_HOLD_MS / 2);
        expect(rowTexts(live.id)).toEqual([SPOKEN_CONTENT]);
      } finally {
        live.dispose();
      }
    });

    test("a frame arriving after the check rides the next turn", async () => {
      // The wait covers what was in flight when the turn asked. A keep the
      // client sends while the turn is already waiting is the next turn's to
      // wait for, which is what keeps the hold bounded by work already queued.
      const live = liveConversation("Sight hold boundary");
      const firstGate = deferred();
      const secondGate = deferred();
      try {
        const first = await uploadFrame("hold-boundary-first.png");
        const second = await uploadFrame("hold-boundary-second.png");
        frameGates.push(firstGate.promise, secondGate.promise);

        const firstKeep = persistAmbientSightFrame(live.id, first, "voice");
        const turn = launchTurn(live.id);
        await sleep(20);

        const secondKeep = persistAmbientSightFrame(live.id, second, "voice");
        firstGate.open();
        await firstKeep;
        await turn;

        expect(rowTexts(live.id)).toEqual([FRAME_CONTENT, SPOKEN_CONTENT]);

        secondGate.open();
        await secondKeep;
        expect(rowTexts(live.id)).toEqual([
          FRAME_CONTENT,
          SPOKEN_CONTENT,
          FRAME_CONTENT,
        ]);
      } finally {
        firstGate.open();
        secondGate.open();
        live.dispose();
      }
    });
  });
});
