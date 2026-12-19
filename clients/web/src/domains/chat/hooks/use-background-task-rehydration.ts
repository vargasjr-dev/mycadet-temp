import { useEffect } from "react";

import { backgroundtoolsGet } from "@/generated/daemon/sdk.gen";
import { captureError } from "@/lib/error-reporting/capture-error";
import {
  useBackgroundTaskStore,
  type BackgroundTaskEntry,
} from "@/domains/chat/background-task-store";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

type BackgroundToolsData = NonNullable<
  Awaited<ReturnType<typeof backgroundtoolsGet>>["data"]
>;
/** A single active-tool row from the daemon list route. */
type BackgroundToolListItem = BackgroundToolsData["tools"][number];
/** A single recently-completed row from the daemon list route. */
type CompletedBackgroundToolListItem = NonNullable<
  BackgroundToolsData["completed"]
>[number];

function toTaskEntry(tool: BackgroundToolListItem): BackgroundTaskEntry {
  return {
    id: tool.id,
    toolName: tool.toolName,
    conversationId: tool.conversationId,
    command: tool.command,
    startedAt: tool.startedAt,
    status: "running",
  };
}

function toCompletedTaskEntry(
  tool: CompletedBackgroundToolListItem,
): BackgroundTaskEntry {
  return {
    id: tool.id,
    toolName: tool.toolName,
    conversationId: tool.conversationId,
    command: tool.command,
    startedAt: tool.startedAt,
    status: tool.status,
    exitCode: tool.exitCode,
    output: tool.output,
    completedAt: tool.completedAt,
  };
}

/** Active (still-running) tasks and recently-completed terminal tasks. */
export interface BackgroundTaskSnapshot {
  active: BackgroundTaskEntry[];
  completed: BackgroundTaskEntry[];
}

/**
 * Fetch the authoritative task snapshot for a conversation: the daemon's active
 * tools plus its recently-completed ring. Returns `null` on a failed/non-ok
 * fetch so callers distinguish "couldn't load" from an authoritative empty
 * snapshot (which must retire stale tasks).
 */
export async function fetchBackgroundTasks(
  assistantId: string,
  conversationId: string,
): Promise<BackgroundTaskSnapshot | null> {
  try {
    const { data, response } = await backgroundtoolsGet({
      path: { assistant_id: assistantId },
      query: { conversationId },
      throwOnError: false,
    });
    if (!response?.ok || !data?.tools) {
      return null;
    }
    return {
      active: data.tools.map(toTaskEntry),
      completed: (data.completed ?? []).map(toCompletedTaskEntry),
    };
  } catch (err) {
    captureError(err, { context: "fetchBackgroundTasks" });
    return null;
  }
}

/** Ids of tasks in the store that belong to `conversationId`. */
function knownTaskIdsFor(conversationId: string): string[] {
  const { byId } = useBackgroundTaskStore.getState();
  return Object.keys(byId).filter(
    (id) => byId[id]?.conversationId === conversationId,
  );
}

export function applyBackgroundTaskSnapshot(
  snapshot: BackgroundTaskSnapshot | null,
  knownIds: string[],
): void {
  if (snapshot === null) {
    return;
  }
  const store = useBackgroundTaskStore.getState();
  const seedable = [...snapshot.active, ...snapshot.completed];
  if (seedable.length > 0) {
    store.seedFromHistory(seedable);
  }
  // Only the still-active ids count as "present"; a completed entry was seeded
  // terminal above, so retireMissing skips it (not an active status) regardless.
  store.retireMissing(
    snapshot.active.map((e) => e.id),
    knownIds,
  );
}

/** Reconcile task status without applying a response from a retired page/assistant. */
export async function reconcileBackgroundTasks(
  assistantId: string,
  conversationId: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const knownIds = knownTaskIdsFor(conversationId);
  const snapshot = await fetchBackgroundTasks(assistantId, conversationId);
  if (isCurrent()) {
    applyBackgroundTaskSnapshot(snapshot, knownIds);
  }
}

export function useBackgroundTaskRehydration(
  conversationId: string | null,
): void {
  const assistantId = useActiveAssistantId();

  useEffect(() => {
    if (!assistantId || !conversationId) {
      return;
    }
    let cancelled = false;
    void reconcileBackgroundTasks(
      assistantId,
      conversationId,
      () => !cancelled,
    );
    return () => {
      cancelled = true;
    };
  }, [assistantId, conversationId]);

  useBusSubscription(
    "sse.opened",
    ({ assistantId: openedAssistantId, cause }) => {
      if (cause === "fresh" || cause === "anchor") {
        return;
      }
      if (
        !assistantId ||
        !conversationId ||
        openedAssistantId !== assistantId
      ) {
        return;
      }
      void reconcileBackgroundTasks(assistantId, conversationId);
    },
  );
}
