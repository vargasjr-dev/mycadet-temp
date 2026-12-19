import { useEffect, useLayoutEffect, useRef } from "react";
import type { MutableRefObject } from "react";

import * as assistantApi from "@mycadet/assistant-api";
import type { MessagesGetResponse } from "@/generated/daemon/types.gen";
import {
  type ChatDebugEventsApi,
  eventsDebugApi,
} from "@/domains/chat/api/debug-api";
import { fetchConversationMessages as defaultFetchConversationMessages } from "@/domains/chat/api/messages";
import { useStreamStore } from "@/domains/chat/stream-store";
import type {
  PendingAcpConnectState,
  PendingConfirmationState,
  PendingContactRequestState,
  PendingQuestionState,
  PendingSecretState,
} from "@/types/interaction-ui-types";
import {
  type DiagnosticsEvent,
  getDiagnosticsEvents,
  getLifecycleDiagnosticsEvents,
  recordDiagnostic,
} from "@/lib/diagnostics";
import type { DisplayMessage } from "@/domains/chat/types/types";
import type { ReconcileActiveConversationResult } from "@/domains/chat/hooks/use-message-reconciliation";
import { setImpersonatedAssistantVersion } from "@/lib/backwards-compat/impersonate-version-flag";
import { toggleAppIframeSandboxDisabled } from "@/lib/app-sandbox-debug-flag";
import { classifyScrollPosition } from "@/domains/chat/transcript/transcript-scroll-utils";
import type { TranscriptHandle } from "@/domains/chat/transcript/transcript";
import type { TranscriptItem } from "@/domains/chat/transcript/types";
import {
  type TerminalReason,
  type TurnPhase,
  type TurnState,
  isSending,
  isThinking,
} from "@/domains/chat/turn-store";
import {
  type UIContext,
  isAssistantBusy,
  shouldShowThinkingIndicator,
} from "@/domains/chat/turn-selectors";
import { useConversationStore } from "@/stores/conversation-store";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Per-condition snapshot returned by {@link ChatDebugApi.thinkingIndicator}.
 *
 * Each boolean is one of the AND-clauses inside {@link shouldShowThinkingIndicator}
 * (or its inverse, when the predicate negates the field). When `visible` is
 * `false`, callers can scan {@link ChatDebugThinkingIndicator.failingConditions}
 * to see exactly which clauses blocked the indicator.
 */
export interface ChatDebugThinkingConditions {
  isSending: boolean;
  isThinking: boolean;
  restoredProcessing: boolean;
  /** Number of in-flight tool calls. Predicate requires `=== 0`. */
  activeToolCallCount: number;
  /** Daemon-provided activity label (e.g. "Processing bash results"). */
  statusText: string | null;
  /** Pending-prompt gates from the UI context. */
  hasPendingSecret: boolean;
  hasPendingConfirmation: boolean;
  hasPendingQuestion: boolean;
  hasPendingContactRequest: boolean;
  hasUncompletedVisibleSurface: boolean;
  hasStreamingAssistantMessage: boolean;
  /** True when the live assistant message already has reasoning content, so the
   * inline `SingleActivity` owns the loading state and the dots row defers. */
  hasStreamingAssistantThinking: boolean;
  activeConversationIsProcessing: boolean;
  hasPendingAssistantResponse: boolean;
}

export interface ChatDebugThinkingDoneSignal {
  /** True iff the turn reducer has reached a terminal state (idle/errored
   *  with no active turn id). */
  terminal: boolean;
  /** Current turn phase. */
  phase: TurnPhase;
  /** Last terminal reason recorded by the reducer. `null` if the turn is
   *  still active or has never terminated since mount. */
  lastTerminalReason: TerminalReason;
}

export interface PendingInteractionsSnapshot {
  submittingByKind: Record<string, string | null>;
  pendingSecret: PendingSecretState | null;
  pendingConfirmation: PendingConfirmationState | null;
  pendingContactRequest: PendingContactRequestState | null;
  pendingQuestion: PendingQuestionState | null;
  isQuestionCardDismissed: boolean;
  /** Tool-call id paired with the currently-rendered inline confirmation,
   *  or `null` when no inline confirmation is active. */
  inlineConfirmationToolCallId: string | null;
  /** The inline "Connect Claude Code" prompt currently raised by a failed
   *  `acp_spawn`, or `null` when no Connect card is showing. */
  pendingAcpConnect: PendingAcpConnectState | null;
  /** Tool-call ids whose Connect card was dismissed in this session, sorted
   *  so the dump is stable across captures. A dismissed id suppresses the
   *  card even when the same failure is replayed by a resync. */
  dismissedAcpConnectToolUseIds: string[];
  /** True while a completed connect flow is waiting for the chat view to
   *  fire its hidden continuation send. */
  pendingAcpContinue: boolean;
}

export interface ChatDebugStreamingRing {
  isAssistantBusy: boolean;
  shouldShowThinkingIndicator: boolean;
  activeConversationIsProcessing: boolean | undefined;
}

/** Result of {@link ChatDebugApi.thinkingIndicator}. */
export interface ChatDebugThinkingIndicator {
  /** Live evaluation of {@link shouldShowThinkingIndicator}. */
  visible: boolean;
  /** Raw turn-state snapshot at evaluation time. */
  turnState: TurnState;
  /** Raw UI-context snapshot at evaluation time. */
  uiContext: UIContext;
  /** Per-clause evaluation of the predicate. */
  conditions: ChatDebugThinkingConditions;
  /** Names of the clauses currently blocking visibility. Empty when
   *  `visible` is true. */
  failingConditions: string[];
  done: ChatDebugThinkingDoneSignal;
}

export interface ChatDebugScrollState {
  /** ISO timestamp of when the snapshot was captured. */
  capturedAt: string;

  scrollTop: number | null;
  scrollHeight: number | null;
  clientHeight: number | null;

  distanceFromBottom: number | null;
  distanceFromTop: number | null;

  isPinnedToLatest: boolean | null;
  showScrollToLatest: boolean | null;

  /** Pagination context from React state (always available). */
  hasMore: boolean;
  isLoadingOlder: boolean;
  itemCount: number;

  /**
   * Whether the current geometry + pagination would trigger a load-older
   * fetch. True when we are near the top, more pages exist, and nothing is
   * already in flight.
   */
  shouldLoadOlder: boolean;

  /** Human-readable summary for DevTools quick diagnosis. */
  diagnosis: string;
}

/**
 * Kind prefixes that make up the reconciliation triage view returned by
 * {@link ChatDebugApi.getReconciliationDiagnostics}: the reconcile loop
 * itself (`reconciliation_*`, `debug_force_reconcile_*`), the pre-updater
 * drop gates that silently discard SSE events (`sse_event_seq_replayed`,
 * `sse_event_wrong_conversation*`, `sse_event_stale`), and the seq-frontier
 * transitions that explain them (`sse_seq_generation_reset`,
 * `sse_seq_gap_detected`).
 */
export const RECONCILIATION_DIAGNOSTIC_KIND_PREFIXES: readonly string[] = [
  "reconciliation_",
  "debug_force_reconcile_",
  "sse_event_seq_replayed",
  "sse_event_wrong_conversation",
  "sse_event_stale",
  "sse_seq_generation_reset",
  "sse_seq_gap_detected",
];

/** The dev API surface attached to `window._cadetDebug.chat`. */
export interface ChatDebugApi {
  getClientMessages(limit?: number): DisplayMessage[];
  getTranscriptItems(): TranscriptItem[];
  getPhase(): TurnPhase;
  thinkingIndicator(): ChatDebugThinkingIndicator;
  streamingRing(): ChatDebugStreamingRing;
  /**
   * [experimental] Imperatively trigger a reconcile of the active conversation
   * against `/v1/history`. Returns the same shape as the watchdog /
   * resume / cache-restore reconcile paths. Subject to change.
   */
  forceReconcile(): Promise<ReconcileActiveConversationResult>;
  serverMessages(): Promise<MessagesGetResponse | undefined>;
  listPendingInteractions(): PendingInteractionsSnapshot;
  getScrollState(): ChatDebugScrollState;
  getDiagnostics(kindPrefix?: string): DiagnosticsEvent[];
  getLifecycleDiagnostics(kindPrefix?: string): DiagnosticsEvent[];
  getReconciliationDiagnostics(): DiagnosticsEvent[];
  /** Print help for this API. Log-only, returns undefined. */
  help(): void;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

const DEFAULT_CLIENT_MESSAGES_LIMIT = 20;
const ROOT_NS = "_cadetDebug";
const CHAT_NS = "chat";
const FLAGS_NS = "flags";

export interface ChatDebugRefs {
  /**
   * Post-`sanitizeDisplayMessages` snapshot. Populated by
   * `chat-route-content.tsx` and read by `getClientMessages()`.
   */
  sanitizedMessagesRef: MutableRefObject<DisplayMessage[]>;
  transcriptItemsRef: MutableRefObject<TranscriptItem[]>;
  /**
   * Ref to the mounted `<Transcript />` imperative handle. Used by
   * {@link ChatDebugApi.getScrollState} to read scroll geometry directly
   * from the DOM. `current` is null when no chat route is mounted.
   */
  transcriptRef: { current: TranscriptHandle | null };

  /**
   * Reads the latest transcript pagination state (`hasMore`,
   * `isLoadingOlder`) for {@link ChatDebugApi.getScrollState}. Held as a
   * getter rather than a ref because pagination lives in React state
   * (useState) in ChatPage, not in a dedicated ref.
   */
  getScrollPagination: () => { hasMore: boolean; isLoadingOlder: boolean };
  /**
   * Reads the current assistantId. Held as a getter rather than a ref
   * because the value lives in a hook return value in ChatPage, not in
   * a dedicated ref.
   */
  getAssistantId: () => string | null;
  /**
   * Reads the current {@link TurnState}. Held as a getter rather than a
   * ref because the turn state lives in a Zustand store
   * (`useTurnStore.getState()`), not a React ref. The store fields are
   * a superset of `TurnState`, so the returned value satisfies the
   * structural type.
   */
  getTurnState: () => TurnState;
  /**
   * Reads the current {@link UIContext} that the chat page passes to
   * {@link shouldShowThinkingIndicator}. Held as a getter because the
   * inputs (pendingSecret, pendingConfirmation, surface counts, etc.)
   * live in React state across multiple components, not in a single ref.
   * Routed through `latestRefs` in {@link useChatDebugApi} so the API
   * sees fresh values on every call without re-installing.
   */
  getUIContext: () => UIContext;
  getPendingInteractionsSnapshot: () => PendingInteractionsSnapshot;
  reconcileActiveConversation: () => Promise<ReconcileActiveConversationResult>;
  /**
   * Optional injector for the `/v1/history` fetch. Defaults to
   * {@link fetchConversationMessages} from `@/domains/chat/api/messages.js`
   * when omitted. Injected primarily so unit tests can substitute a fake
   * without mocking the whole module (which would leak to sibling test
   * files in the same process).
   */
  historyFetcher?: (
    assistantId: string,
    conversationId: string,
  ) => Promise<MessagesGetResponse | undefined>;
}

/** Marker substituted for redacted confirmation-input values. */
const REDACTED_CONFIRMATION_INPUT_VALUE = "[redacted]";

function redactPendingInteractions(
  snapshot: PendingInteractionsSnapshot,
): PendingInteractionsSnapshot {
  const { pendingConfirmation } = snapshot;
  if (!pendingConfirmation?.input) {
    return snapshot;
  }
  return {
    ...snapshot,
    pendingConfirmation: {
      ...pendingConfirmation,
      input: Object.fromEntries(
        Object.keys(pendingConfirmation.input).map((key) => [
          key,
          REDACTED_CONFIRMATION_INPUT_VALUE,
        ]),
      ),
    },
  };
}

/**
 * Build the {@link ChatDebugApi} closure-bound to a set of refs. Pure
 * factory so it can be unit-tested without a `window`.
 */
export function createChatDebugApi(refs: ChatDebugRefs): ChatDebugApi {
  function getClientMessages(
    limit: number = DEFAULT_CLIENT_MESSAGES_LIMIT,
  ): DisplayMessage[] {
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.floor(limit)
        : DEFAULT_CLIENT_MESSAGES_LIMIT;
    const messages = refs.sanitizedMessagesRef.current ?? [];
    const startIndex = Math.max(0, messages.length - safeLimit);
    return messages.slice(startIndex);
  }

  function getTranscriptItems(): TranscriptItem[] {
    return refs.transcriptItemsRef.current ?? [];
  }

  function getPhase(): TurnPhase {
    return refs.getTurnState().phase;
  }

  function thinkingIndicator(): ChatDebugThinkingIndicator {
    const turnState = refs.getTurnState();
    const uiContext = refs.getUIContext();

    const restoredProcessing =
      uiContext.activeConversationIsProcessing === true &&
      uiContext.hasPendingAssistantResponse === true;

    const conditions: ChatDebugThinkingConditions = {
      isSending: isSending(turnState.phase),
      isThinking: isThinking(turnState.phase),
      restoredProcessing,
      activeToolCallCount: turnState.activeToolCallCount,
      statusText: turnState.statusText,
      hasPendingSecret: uiContext.hasPendingSecret,
      hasPendingConfirmation: uiContext.hasPendingConfirmation,
      hasPendingQuestion: uiContext.hasPendingQuestion,
      hasPendingContactRequest: uiContext.hasPendingContactRequest,
      hasUncompletedVisibleSurface: uiContext.hasUncompletedVisibleSurface,
      hasStreamingAssistantMessage: uiContext.hasStreamingAssistantMessage,
      hasStreamingAssistantThinking: uiContext.hasStreamingAssistantThinking,
      activeConversationIsProcessing:
        uiContext.activeConversationIsProcessing === true,
      hasPendingAssistantResponse:
        uiContext.hasPendingAssistantResponse === true,
    };

    // Mirror the AND-clauses of `shouldShowThinkingIndicator` exactly so a
    // false `visible` lines up with the list of blocking clauses. Order here
    // matches the order in the predicate body.
    const failingConditions: string[] = [];
    if (!(conditions.isSending || conditions.restoredProcessing)) {
      failingConditions.push("notSendingAndNotRestoredProcessing");
    }
    if (conditions.hasPendingSecret) {
      failingConditions.push("hasPendingSecret");
    }
    if (conditions.hasPendingConfirmation) {
      failingConditions.push("hasPendingConfirmation");
    }
    if (conditions.hasPendingQuestion) {
      failingConditions.push("hasPendingQuestion");
    }
    if (conditions.hasPendingContactRequest) {
      failingConditions.push("hasPendingContactRequest");
    }
    if (conditions.hasUncompletedVisibleSurface) {
      failingConditions.push("hasUncompletedVisibleSurface");
    }
    if (
      !(
        conditions.isThinking ||
        conditions.restoredProcessing ||
        !conditions.hasStreamingAssistantMessage
      )
    ) {
      failingConditions.push("streamingAssistantMessageActive");
    }
    if (conditions.hasStreamingAssistantThinking) {
      failingConditions.push("hasStreamingAssistantThinking");
    }
    if (conditions.activeToolCallCount > 0) {
      failingConditions.push("activeToolCallCount>0");
    }

    const visible = shouldShowThinkingIndicator(
      turnState.phase,
      turnState.activeToolCallCount,
      uiContext,
    );
    // Cross-check: the failingConditions list should be empty iff visible is
    // true. If this ever drifts we want the test suite (and DevTools users) to
    // notice immediately rather than chasing a confusing report.
    if (visible !== (failingConditions.length === 0)) {
      recordDiagnostic("debug_thinking_indicator_drift", {
        visible,
        failingConditionCount: failingConditions.length,
      });
    }

    const phase = turnState.phase;
    const terminal =
      (phase === "idle" || phase === "errored") &&
      turnState.activeTurnId === null;
    const lastTerminalReason = turnState.lastTerminalReason;

    return {
      visible,
      turnState,
      uiContext,
      conditions,
      failingConditions,
      done: {
        terminal,
        phase,
        lastTerminalReason,
      },
    };
  }

  function streamingRing(): ChatDebugStreamingRing {
    const turnState = refs.getTurnState();
    const uiContext = refs.getUIContext();

    return {
      isAssistantBusy: isAssistantBusy(turnState.phase, uiContext),
      shouldShowThinkingIndicator: shouldShowThinkingIndicator(
        turnState.phase,
        turnState.activeToolCallCount,
        uiContext,
      ),
      activeConversationIsProcessing: uiContext.activeConversationIsProcessing,
    };
  }

  async function forceReconcile(): Promise<ReconcileActiveConversationResult> {
    recordDiagnostic("debug_force_reconcile_start", {
      activeConversationId:
        useConversationStore.getState().activeConversationId,
      assistantId: refs.getAssistantId(),
    });
    const result = await refs.reconcileActiveConversation();
    recordDiagnostic("debug_force_reconcile_result", {
      activeConversationId:
        useConversationStore.getState().activeConversationId,
      changed: result.changed,
      messagesAdded: result.messagesAdded,
      assistantProgress: result.assistantProgress,
    });
    return result;
  }

  async function serverMessages(): Promise<MessagesGetResponse | undefined> {
    // Resolve context from stream store first (matches what reconcile
    // would use); fall back to assistantId + activeConversationId so
    // the call still works during a brief conv-switch window where
    // the stream context is transiently null.
    const streamContext = useStreamStore.getState().streamContext;
    const assistantId =
      streamContext?.assistantId ?? refs.getAssistantId() ?? null;
    const conversationId =
      streamContext?.conversationId ??
      useConversationStore.getState().activeConversationId ??
      null;
    if (!assistantId || !conversationId) {
      throw new Error(
        "serverMessages: no active assistant/conversation context",
      );
    }
    const historyFetcher =
      refs.historyFetcher ?? defaultFetchConversationMessages;
    return await historyFetcher(assistantId, conversationId);
  }

  function listPendingInteractions(): PendingInteractionsSnapshot {
    return redactPendingInteractions(refs.getPendingInteractionsSnapshot());
  }

  function getScrollState(): ChatDebugScrollState {
    const capturedAt = new Date().toISOString();
    const itemCount = refs.transcriptItemsRef.current?.length ?? 0;
    const pagination = refs.getScrollPagination();

    const el = refs.transcriptRef.current?.getScrollElement() ?? null;
    if (!el) {
      return {
        capturedAt,
        scrollTop: null,
        scrollHeight: null,
        clientHeight: null,
        distanceFromBottom: null,
        distanceFromTop: null,
        isPinnedToLatest: null,
        showScrollToLatest: null,
        hasMore: pagination.hasMore,
        isLoadingOlder: pagination.isLoadingOlder,
        itemCount,
        shouldLoadOlder: false,
        diagnosis:
          "Transcript scroll container not mounted - check React component tree.",
      };
    }

    const scrollTop = el.scrollTop;
    const scrollHeight = el.scrollHeight;
    const clientHeight = el.clientHeight;
    const distanceFromBottom = scrollHeight - clientHeight - scrollTop;
    const distanceFromTop = scrollTop;

    const classification = classifyScrollPosition(
      { scrollTop, scrollHeight, clientHeight },
      {
        hasMore: pagination.hasMore,
        isLoadingOlder: pagination.isLoadingOlder,
        hasConversation: itemCount > 0,
      },
    );

    const diagnosis = (() => {
      if (!pagination.hasMore) {
        return `At top of content, server says no more history. itemCount=${itemCount}`;
      }
      if (pagination.isLoadingOlder) {
        return `Already loading older messages - scroll handler fired correctly. itemCount=${itemCount}`;
      }
      if (classification.shouldLoadOlder) {
        return `NEAR TOP (distanceFromTop=${Math.round(distanceFromTop)}px) and shouldLoadOlder=true but NOT loading - scroll handler may be stuck. itemCount=${itemCount}`;
      }
      if (classification.isPinned) {
        return `Pinned to bottom (distanceFromBottom=${Math.round(distanceFromBottom)}px). Scrolling up should unpin. itemCount=${itemCount}`;
      }
      return `Mid-scroll (distanceFromBottom=${Math.round(distanceFromBottom)}px, distanceFromTop=${Math.round(distanceFromTop)}px). itemCount=${itemCount}`;
    })();

    return {
      capturedAt,
      scrollTop,
      scrollHeight,
      clientHeight,
      distanceFromBottom,
      distanceFromTop,
      isPinnedToLatest: classification.isPinned,
      showScrollToLatest: classification.showScrollToLatest,
      hasMore: pagination.hasMore,
      isLoadingOlder: pagination.isLoadingOlder,
      itemCount,
      shouldLoadOlder: classification.shouldLoadOlder,
      diagnosis,
    };
  }

  function filterByKindPrefix(
    events: DiagnosticsEvent[],
    kindPrefix?: string,
  ): DiagnosticsEvent[] {
    if (!kindPrefix) {
      return events;
    }
    return events.filter((event) => event.kind.startsWith(kindPrefix));
  }

  function getDiagnostics(kindPrefix?: string): DiagnosticsEvent[] {
    return filterByKindPrefix(getDiagnosticsEvents(), kindPrefix);
  }

  function getLifecycleDiagnostics(kindPrefix?: string): DiagnosticsEvent[] {
    return filterByKindPrefix(getLifecycleDiagnosticsEvents(), kindPrefix);
  }

  function getReconciliationDiagnostics(): DiagnosticsEvent[] {
    return getDiagnosticsEvents().filter((event) =>
      RECONCILIATION_DIAGNOSTIC_KIND_PREFIXES.some((prefix) =>
        event.kind.startsWith(prefix),
      ),
    );
  }

  function help(): void {
    const lines = [
      "window._cadetDebug.chat - surgical chat debug API",
      "",
      "  .getClientMessages(n?)     last N DisplayMessage[] the UI is rendering (post-sanitize)",
      "  .getTranscriptItems()      full virtualized row list - messages + thinking + pending prompts",
      "  .getPhase()                current turn phase (idle/queued/thinking/streaming/awaiting_user_input/errored)",
      "  .thinkingIndicator()       live evaluation of the `...` predicate + done signal",
      "                              .visible / .failingConditions tell you why dots are or aren't showing",
      "                              .done.terminal / .done.lastTerminalReason tell you if the turn is finished",
      "  .streamingRing()           raw values for thinking dots + avatar busy morph - .isAssistantBusy / .shouldShowThinkingIndicator / .activeConversationIsProcessing",
      "  .forceReconcile()          [experimental] imperatively run /v1/history reconcile",
      "  .serverMessages()          [experimental] fetch /v1/history and return the server snapshot response (messages + seq)",
      "                              (diff against getClientMessages() manually in the console)",
      "  .listPendingInteractions() frontend-tracked pending prompts (secret/confirmation/",
      "                              contact-request/question/acp-connect) and submission flags",
      "  .getScrollState()          scroll geometry + pagination - why can't I scroll up?",
      "                              .diagnosis gives a human-readable summary",
      "  .getDiagnostics(prefix?)   main diagnostics ring (per-delta SSE / drop gates / history applies),",
      "                              optionally filtered by kind prefix, e.g. .getDiagnostics('sse_event_')",
      "  .getLifecycleDiagnostics(prefix?)  durable lifecycle ring - stream open/close/reconnect, visibility, network",
      "  .getReconciliationDiagnostics()    curated timeline: reconcile loop + SSE drop gates + seq resets/gaps -",
      "                              the 'streamed text never showed up' triage view",
      "  .help()                    print this message",
    ];
    console.log(lines.join("\n"));
  }

  return {
    getClientMessages,
    getTranscriptItems,
    getPhase,
    thinkingIndicator,
    streamingRing,
    forceReconcile,
    serverMessages,
    listPendingInteractions,
    getScrollState,
    getDiagnostics,
    getLifecycleDiagnostics,
    getReconciliationDiagnostics,
    help,
  };
}

// ---------------------------------------------------------------------------
// Global install / uninstall
// ---------------------------------------------------------------------------

const EVENTS_NS = "events";
const API_NS = "api";

/**
 * Dev-only toggle surface. Each function is a single-purpose imperative
 * flip, called from the console. Toggles that change React hook ordering
 * or module-load constants reload the page so the new value takes effect
 * cleanly; the rest apply in place.
 */
export interface CadetDebugFlagsApi {
  impersonateVersion(value?: string | null): string | null;
  /** Render app iframes without their `sandbox` attribute, giving the
   *  app document the host's origin so origin-gated APIs
   *  (`getDisplayMedia()`, …) work. Costs the isolation the sandbox
   *  buys, so it is off by default and lives only in memory: a reload
   *  restores the sandbox.
   *
   *  - `toggleAppsSandboxDisabled()`      : flip the current value.
   *  - `toggleAppsSandboxDisabled(true)`  : drop the sandbox.
   *  - `toggleAppsSandboxDisabled(false)` : restore it.
   *
   *  Open apps reload in place, so no page reload is needed. Returns the
   *  value in effect after the call. */
  toggleAppsSandboxDisabled(value?: boolean): boolean;
}

interface CadetDebugRoot extends Record<string, unknown> {
  [EVENTS_NS]?: ChatDebugEventsApi;
  [CHAT_NS]?: ChatDebugApi;
  [API_NS]?: typeof assistantApi;
  [FLAGS_NS]?: CadetDebugFlagsApi;
}

declare global {
  interface Window {
    _cadetDebug?: CadetDebugRoot;
  }
}

export function installCadetDebugApi(
  chatApi: ChatDebugApi,
  flagsApi: CadetDebugFlagsApi,
): () => void {
  const win: Omit<Window, typeof ROOT_NS> & {
    [ROOT_NS]?: CadetDebugRoot;
  } = window;
  const existing: CadetDebugRoot = win[ROOT_NS] ?? {};
  existing[EVENTS_NS] = eventsDebugApi;
  existing[CHAT_NS] = chatApi;
  existing[API_NS] = assistantApi;
  existing[FLAGS_NS] = flagsApi;
  win[ROOT_NS] = existing;
  return () => {
    const current = win[ROOT_NS];
    if (!current) {
      return;
    }
    if (current[CHAT_NS] === chatApi) {
      delete current[CHAT_NS];
      delete current[EVENTS_NS];
      delete current[API_NS];
      delete current[FLAGS_NS];
    }
    if (Object.keys(current).length === 0) {
      delete win[ROOT_NS];
    }
  };
}

// ---------------------------------------------------------------------------
// React hook
// ---------------------------------------------------------------------------

export function useChatDebugApi(refs: ChatDebugRefs): void {
  const latestRefs = useRef(refs);
  useLayoutEffect(() => {
    latestRefs.current = refs;
  });

  useEffect(() => {
    const stableRefs: ChatDebugRefs = {
      sanitizedMessagesRef: refs.sanitizedMessagesRef,
      transcriptItemsRef: refs.transcriptItemsRef,
      transcriptRef: refs.transcriptRef,

      getAssistantId: () => latestRefs.current.getAssistantId(),
      getTurnState: () => latestRefs.current.getTurnState(),
      getUIContext: () => latestRefs.current.getUIContext(),
      getPendingInteractionsSnapshot: () =>
        latestRefs.current.getPendingInteractionsSnapshot(),
      getScrollPagination: () => latestRefs.current.getScrollPagination(),
      reconcileActiveConversation: () =>
        latestRefs.current.reconcileActiveConversation(),
      historyFetcher: refs.historyFetcher,
    };
    const api = createChatDebugApi(stableRefs);
    const flagsApi: CadetDebugFlagsApi = {
      impersonateVersion: setImpersonatedAssistantVersion,
      toggleAppsSandboxDisabled: toggleAppIframeSandboxDisabled,
    };
    return installCadetDebugApi(api, flagsApi);
  }, []);
}
