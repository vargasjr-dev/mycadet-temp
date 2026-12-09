import { useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import {
  isLlmRequestLogsDisabledError,
  useConversationMessageList,
  useLlmContext,
} from "@/domains/chat/inspector/inspector-api";
import { configGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { configPatch } from "@/generated/daemon/sdk.gen";
import {
  buildInspectorExportFilename,
  buildInspectorExportZipBlobBatched,
} from "@/domains/chat/inspector/inspector-export";
import { llmCallDetailQueryOptions } from "@/domains/chat/inspector/inspector-detail-api";
import { llmLogPayloadQueryOptions } from "@/domains/chat/inspector/inspector-payload-api";
import { inspectorColors as c } from "@/domains/chat/inspector/inspector-tokens";
import { buildTurnTimeline } from "@/domains/chat/inspector/timeline/timeline-model";
import { TurnTimeline } from "@/domains/chat/inspector/timeline/turn-timeline";
import { LoadOlderTurns } from "@/domains/chat/inspector/timeline/load-older-turns";
import { CallDetailPane } from "@/domains/chat/inspector/detail/call-detail-pane";
import { ConversationPanel } from "@/domains/chat/inspector/detail/conversation-panel";
import {
  ExportProgressModal,
  type ExportPhase,
} from "@/domains/chat/inspector/components/export-progress-modal";
import { supportsLlmContextSummaryView } from "@/lib/backwards-compat/llm-context-summary-view";
import { isElectron } from "@/runtime/is-electron";
import { routes } from "@/utils/routes";
import { useDisplayConversationTitle } from "@/utils/conversation-title";
import { useActiveConversation } from "@/domains/chat/hooks/use-active-conversation";
import { t } from "@/i18n";
import type {
  LlmContextResponse,
  LLMRequestLogEntry,
} from "@mycadet/assistant-api";
import { Button } from "@mycadet/design-library";
import { toast } from "@mycadet/design-library/components/toast";
import { Toggle } from "@mycadet/design-library/components/toggle";
import { AlertCircle } from "lucide-react";

/** Turns rendered before the explicit "load older" affordance fires. */
const TURN_WINDOW = 20;

/**
 * `/assistant/conversations/:conversationId/inspect` — the timeline
 * inspector (approved mockups: boards 03/06/07/08). The transcript and the
 * conversation's LLM call logs interleave into turn cards; the right pane
 * shows either the conversation summary (no selection) or the selected
 * call's detail. Selection is `?callId=` in the URL — every row is a real
 * link state, back/forward navigable.
 */
export function InspectPage(): ReactNode {
  const { conversationId } = useParams<{ conversationId: string }>();

  if (!conversationId) {
    return (
      <CenteredMessage tone="muted">
        {t("chat:inspectPage.loading")}
      </CenteredMessage>
    );
  }

  return <Inspector conversationId={conversationId} />;
}

interface InspectorProps {
  conversationId: string;
}

function Inspector({ conversationId }: InspectorProps): ReactNode {
  const assistantId = useActiveAssistantId();
  const electron = isElectron();
  const [searchParams] = useSearchParams();
  const callIdParam = searchParams.get("callId");

  const { data, isLoading, isError, error, refetch } = useLlmContext(
    assistantId,
    conversationId,
    null,
  );
  const logs = useMemo(() => data?.logs ?? [], [data?.logs]);
  const { data: messages } = useConversationMessageList(
    assistantId,
    conversationId,
  );

  const timeline = useMemo(
    () => buildTurnTimeline(messages ?? [], logs),
    [messages, logs],
  );

  const selectedLog = useMemo<LLMRequestLogEntry | null>(() => {
    if (!callIdParam) {
      return null;
    }
    return logs.find((log) => log.id === callIdParam) ?? null;
  }, [logs, callIdParam]);

  const navigate = useNavigate();
  const selectLog = (logId: string | null): void => {
    const params = new URLSearchParams();
    if (logId) {
      params.set("callId", logId);
    }
    const qs = params.toString();
    const base = routes.inspect(conversationId);
    navigate(qs ? `${base}?${qs}` : base);
  };

  // Turn windowing (board 06): the newest TURN_WINDOW turns render; the
  // chip above the timeline extends the window 20 turns at a time.
  const [visibleTurns, setVisibleTurns] = useState(TURN_WINDOW);
  const turns = useMemo(() => {
    const start = Math.max(0, timeline.turns.length - visibleTurns);
    return timeline.turns.slice(start);
  }, [timeline.turns, visibleTurns]);
  const hiddenTurns = Math.max(0, timeline.turns.length - visibleTurns);
  const olderRange = useMemo(() => {
    if (hiddenTurns === 0) {
      return null;
    }
    const oldestVisibleIndex = turns[0]?.index ?? timeline.turns.length + 1;
    const from = Math.max(
      1,
      oldestVisibleIndex - Math.min(hiddenTurns, TURN_WINDOW),
    );
    return t("chat:inspectPage.turnsWindow", {
      from,
      to: oldestVisibleIndex - 1,
    });
  }, [hiddenTurns, turns, timeline.turns.length]);

  // Newest turns land at the bottom; anchor the first paint there. Only
  // the initial settle scrolls — windowed loading and reads above the
  // fold must not fight the user's scroll position.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const didInitialScroll = useRef(false);
  useEffect(() => {
    if (didInitialScroll.current || logs.length === 0) {
      return;
    }
    didInitialScroll.current = true;
    const node = scrollRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [logs.length]);

  if (isLoading) {
    return (
      <CenteredMessage tone="muted">
        {t("chat:inspectPage.loading")}
      </CenteredMessage>
    );
  }
  if (isError) {
    return isLlmRequestLogsDisabledError(error) ? (
      <LoggingDisabledState
        assistantId={assistantId}
        onEnabled={() => void refetch()}
      />
    ) : (
      <ErrorState error={error} onRetry={() => void refetch()} />
    );
  }
  if (!logs.length) {
    return <EmptyState />;
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      style={{
        background: c.inset,
        ...(electron ? { paddingTop: "2.75rem" } : {}),
      }}
    >
      <TopBar
        assistantId={assistantId}
        conversationId={conversationId}
        context={data}
        turnCount={timeline.turns.length}
        callCount={timeline.totalCalls}
      />
      <div
        className="flex min-h-0 flex-1 gap-4 p-4"
        style={{ borderTop: `1px solid ${c.border}` }}
      >
        <main
          ref={scrollRef}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
        >
          {hiddenTurns > 0 ? (
            <div className="mx-auto mb-6 w-full max-w-[660px]">
              <LoadOlderTurns
                olderTurns={hiddenTurns}
                windowRange={olderRange}
                onLoad={() => setVisibleTurns((count) => count + TURN_WINDOW)}
              />
            </div>
          ) : null}
          <div className="mx-auto w-full max-w-[660px]">
            <TurnTimeline
              turns={turns}
              selectedLogId={selectedLog?.id}
              onSelectLog={selectLog}
            />
          </div>
        </main>
        {/* Desktop detail column (boards 03/06). No selection shows the
            conversation summary. */}
        <aside className="hidden w-[400px] shrink-0 lg:block xl:w-[476px]">
          {selectedLog ? (
            <CallDetailPane log={selectedLog} assistantId={assistantId} />
          ) : (
            <ConversationPanel
              conversationId={conversationId}
              turns={timeline.turns.length}
              calls={timeline.totalCalls}
              costUsd={data?.conversationTotalEstimatedCostUsd}
              startedMs={logs[0]?.createdAt}
            />
          )}
        </aside>
      </div>
      {/* Mobile detail: the pane as a bottom sheet (board 08). */}
      {selectedLog ? (
        <div
          className="fixed inset-x-0 bottom-0 z-40 flex max-h-[70vh] flex-col rounded-t-2xl lg:hidden"
          style={{
            background: c.panel,
            boxShadow: "0 -4px 12px rgba(0,0,0,0.25)",
          }}
        >
          <div className="flex items-center justify-between px-4 pt-3">
            <span
              aria-hidden
              className="h-1 w-12 rounded-full"
              style={{ background: c.active }}
            />
            <button
              type="button"
              onClick={() => selectLog(null)}
              aria-label={t("chat:inspectPage.closeDetailAria")}
              className="text-[11px]"
              style={{ color: c.text3 }}
            >
              ✕
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <CallDetailPane log={selectedLog} assistantId={assistantId} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface TopBarProps {
  assistantId: string | undefined;
  conversationId: string;
  context: LlmContextResponse | undefined;
  turnCount: number;
  callCount: number;
}

interface ExportRun {
  phase: ExportPhase;
  completed: number;
  total: number;
  error: string | null;
}

function TopBar({
  assistantId,
  conversationId,
  context,
  turnCount,
  callCount,
}: TopBarProps): ReactNode {
  const queryClient = useQueryClient();
  const [exportRun, setExportRun] = useState<ExportRun | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const isExporting = exportRun?.phase === "running";

  const canExport = Boolean(assistantId && context && context.logs.length > 0);

  async function handleExport(): Promise<void> {
    if (!assistantId || !context || isExporting) {
      return;
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportRun({
      phase: "running",
      completed: 0,
      total: context.logs.length,
      error: null,
    });

    try {
      // Batched fetch (10 in flight) so a long conversation doesn't fire
      // thousands of simultaneous requests at the daemon.
      const blob = await buildInspectorExportZipBlobBatched(context, {
        fetchPayload: (logId) =>
          queryClient.fetchQuery(llmLogPayloadQueryOptions(assistantId, logId)),
        fetchCallSections: (logId) =>
          supportsLlmContextSummaryView()
            ? queryClient.fetchQuery(
                llmCallDetailQueryOptions(assistantId, logId),
              )
            : Promise.resolve(null),
        onProgress: ({ completed, total }) =>
          setExportRun((prev) =>
            prev && prev.phase === "running"
              ? { ...prev, completed, total }
              : prev,
          ),
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      const { saveFile } = await import("@/runtime/native-file");
      await saveFile(
        blob,
        buildInspectorExportFilename(context.conversationId ?? conversationId),
      );
      setExportRun((prev) => (prev ? { ...prev, phase: "done" } : prev));
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      setExportRun((prev) => ({
        phase: "error",
        completed: prev?.completed ?? 0,
        total: prev?.total ?? 0,
        error:
          err && typeof err === "object" && "message" in err
            ? String(err.message)
            : t("chat:inspectPage.exportFailed"),
      }));
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
    }
  }

  function handleCancelExport(): void {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    setExportRun(null);
  }

  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <TopBarTitle
          assistantId={assistantId}
          conversationId={conversationId}
        />
        <span
          className="hidden text-[9.5px] font-semibold tracking-[0.8px] sm:inline"
          style={{ color: c.text3 }}
        >
          {t("chat:inspectPage.timelineLabel")}
        </span>
        <span
          className="hidden text-[10px] sm:inline"
          style={{ color: c.text3 }}
        >
          {t("chat:inspectPage.timelineStats", {
            calls: callCount,
            turns: turnCount,
          })}
        </span>
        <div className="ml-auto">
          <Button
            variant="outlined"
            size="compact"
            leftIcon={<Download size={16} aria-hidden />}
            disabled={!canExport || isExporting}
            onClick={() => void handleExport()}
            aria-label={t("chat:inspectPage.exportZipAria")}
          >
            {isExporting
              ? t("chat:inspectPage.exporting")
              : t("chat:inspectPage.exportZip")}
          </Button>
        </div>
      </div>
      {exportRun ? (
        <ExportProgressModal
          open
          phase={exportRun.phase}
          completed={exportRun.completed}
          total={exportRun.total}
          error={exportRun.error}
          onCancel={handleCancelExport}
          onRetry={() => void handleExport()}
          onClose={() => setExportRun(null)}
        />
      ) : null}
    </div>
  );
}

function TopBarTitle({
  assistantId,
  conversationId,
}: {
  assistantId: string | undefined;
  conversationId: string;
}): ReactNode {
  const conversation = useActiveConversation(
    assistantId ?? null,
    conversationId,
  );
  const displayTitle = useDisplayConversationTitle();
  return (
    <h1
      className="min-w-0 truncate text-[15px] font-semibold"
      style={{ color: c.text }}
    >
      {displayTitle(conversation?.title)}
    </h1>
  );
}

function CenteredMessage({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "muted" | "default";
}): ReactNode {
  const color = tone === "muted" ? c.text3 : c.text2;
  return (
    <div
      className="flex h-full w-full items-center justify-center p-8 text-[12px]"
      style={{ color }}
    >
      {children}
    </div>
  );
}

function EmptyState(): ReactNode {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-8 text-center">
      <h2 className="text-[13px]" style={{ color: c.text }}>
        {t("chat:inspectPage.emptyTitleConversation")}
      </h2>
      <p className="max-w-md text-[12px]" style={{ color: c.text3 }}>
        {t("chat:inspectPage.emptyBodyConversation")}
      </p>
    </div>
  );
}

function LoggingDisabledState({
  assistantId,
  onEnabled,
}: {
  assistantId: string | undefined;
  onEnabled: () => void;
}): ReactNode {
  const queryClient = useQueryClient();
  const [enabling, setEnabling] = useState(false);

  async function handleEnable(next: boolean): Promise<void> {
    if (!next || enabling || !assistantId) {
      return;
    }
    setEnabling(true);
    try {
      const { response } = await configPatch({
        path: { assistant_id: assistantId },
        body: { llmRequestLogs: { enabled: true } },
        throwOnError: false,
      });
      if (!response?.ok) {
        throw new Error(`HTTP ${response?.status ?? "?"}`);
      }
      void queryClient.invalidateQueries({
        queryKey: configGetQueryKey({ path: { assistant_id: assistantId } }),
      });
      toast.success(t("chat:inspectPage.loggingEnabledToast"));
      onEnabled();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? t("chat:inspectPage.enableLoggingFailedWithMessage", {
              message: err.message,
            })
          : t("chat:inspectPage.enableLoggingFailed"),
      );
    } finally {
      setEnabling(false);
    }
  }

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-8 text-center">
      <AlertCircle size={32} aria-hidden style={{ color: c.text3 }} />
      <h2 className="text-[13px]" style={{ color: c.text }}>
        {t("chat:inspectPage.loggingDisabledTitle")}
      </h2>
      <p className="max-w-md text-[12px]" style={{ color: c.text3 }}>
        {t("chat:inspectPage.loggingDisabledBody")}
      </p>
      <Toggle
        checked={false}
        disabled={enabling || !assistantId}
        onChange={(next) => void handleEnable(next)}
        label={
          enabling
            ? t("chat:inspectPage.enabling")
            : t("chat:inspectPage.enableLogging")
        }
      />
    </div>
  );
}

function ErrorState({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}): ReactNode {
  const message =
    error && typeof error === "object" && "message" in error
      ? String(error.message)
      : t("chat:inspectPage.loadContextFailed");
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-8 text-center">
      <AlertCircle size={32} aria-hidden style={{ color: c.text3 }} />
      <h2 className="text-[13px]" style={{ color: c.text }}>
        {t("chat:inspectPage.loadFailedTitle")}
      </h2>
      <p className="max-w-md text-[12px]" style={{ color: c.text3 }}>
        {message}
      </p>
      <Button variant="outlined" size="compact" onClick={onRetry}>
        {t("chat:inspectPage.retry")}
      </Button>
    </div>
  );
}
