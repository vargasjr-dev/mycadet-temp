/**
 * Zustand store for background bash/host_bash task lifecycle state.
 *
 * Maintains a map of BackgroundTaskEntry records keyed by the `bg-xxxxxxxx`
 * task id, with an ordered list of ids for stable rendering. Unlike the ACP
 * run store, there is no streaming event buffer: a background task is just
 * metadata plus a terminal status/exit-code/output, so the entry settles in a
 * single `completeTask` instead of accumulating chunks. Anchoring is by the
 * synchronous result-parsed task id, so no `byToolUseId`/`highWaterMark`/seq
 * machinery is needed.
 *
 * @see https://zustand.docs.pmnd.rs/guides/flux-inspired-practice
 * @see https://zustand.docs.pmnd.rs/guides/updating-state
 */

import { create } from "zustand";

import type {
  BackgroundToolCompletedEvent,
  BackgroundToolStartedEvent,
} from "@mycadet/assistant-api";
import { createSelectors } from "@/utils/create-selectors";
import {
  isActiveBackgroundTaskStatus,
  type BackgroundTaskStatus,
} from "@/utils/background-task-status";
import {
  mergeTerminalStatus,
  seedEntriesFromHistory,
} from "@/domains/chat/store-helpers/merge-history-entry";
import {
  optimisticCancel,
  optimisticRestore,
  optimisticRetire,
  type OptimisticLifecycleConfig,
} from "@/domains/chat/store-helpers/optimistic-lifecycle";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface BackgroundTaskEntry {
  id: string;
  toolName: string;
  conversationId: string;
  command: string;
  startedAt: number;
  status: BackgroundTaskStatus;
  exitCode?: number | null;
  output?: string;
  completedAt?: number;
}

export interface BackgroundTaskState {
  byId: Record<string, BackgroundTaskEntry>;
  orderedIds: string[];
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export interface BackgroundTaskActions {
  startTask: (event: BackgroundToolStartedEvent) => void;

  completeTask: (event: BackgroundToolCompletedEvent) => void;

  /**
   * Optimistically mark a running task "cancelled" (user pressed Stop). No-op
   * for an unknown or already-terminal task so a finished task is never
   * regressed. The authoritative `completedAt`/`exitCode`/`output` land later
   * via {@link completeTask}, which preserves this "cancelled" status.
   */
  cancelTask: (id: string) => void;

  restoreTaskStatus: (id: string, prev: BackgroundTaskStatus) => void;

  retireMissing: (
    activeIds: string[] | Set<string>,
    knownIds: Iterable<string>,
  ) => void;

  /**
   * Idempotent merge of history entries keyed by id. Adds unseen entries (with
   * ordering) and folds terminal metadata into known ones via
   * {@link mergeHistoryEntry}.
   */
  seedFromHistory: (entries: BackgroundTaskEntry[]) => void;

  reset: () => void;
}

export type BackgroundTaskStore = BackgroundTaskState & BackgroundTaskActions;

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const INITIAL_STATE: BackgroundTaskState = {
  byId: {},
  orderedIds: [],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Fold a history entry into an existing one. A terminal history status wins
 * over a live running one; a live terminal status is not regressed by a
 * non-terminal history status. Terminal metadata fills in where missing.
 */
function mergeHistoryEntry(
  existing: BackgroundTaskEntry,
  incoming: BackgroundTaskEntry,
): BackgroundTaskEntry {
  const status = mergeTerminalStatus(
    existing.status,
    incoming.status,
    isActiveBackgroundTaskStatus,
  );

  return {
    ...existing,
    status,
    exitCode: incoming.exitCode ?? existing.exitCode,
    output: incoming.output ?? existing.output,
    completedAt: incoming.completedAt ?? existing.completedAt,
  };
}

/**
 * Optimistic cancel/restore/retire config for the background-task store. The
 * optimistic cancel sets no `completedAt`, so a non-null `completedAt` marks a
 * settled real terminal that restore must not revive (incl. a racing failed
 * completion that kept the "cancelled" status).
 */
const LIFECYCLE_CONFIG: OptimisticLifecycleConfig<
  BackgroundTaskEntry,
  BackgroundTaskStatus
> = {
  getStatus: (entry) => entry.status,
  isActive: isActiveBackgroundTaskStatus,
  cancelledStatus: "cancelled",
  applyCancel: (entry) => ({ ...entry, status: "cancelled" }),
  applyRestore: (entry, prev) => ({
    ...entry,
    status: prev,
    completedAt: undefined,
  }),
  applyRetire: (entry) => ({ ...entry, status: "cancelled" }),
  isSettled: (entry) => entry.completedAt != null,
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const useBackgroundTaskStoreBase = create<BackgroundTaskStore>()(
  (set, get) => ({
    ...INITIAL_STATE,

    startTask: (event) => {
      const { byId, orderedIds } = get();
      if (byId[event.id]) {
        return;
      }

      const entry: BackgroundTaskEntry = {
        id: event.id,
        toolName: event.toolName,
        conversationId: event.conversationId,
        command: event.command,
        startedAt: event.startedAt,
        status: "running",
      };

      set({
        byId: { ...byId, [event.id]: entry },
        orderedIds: [...orderedIds, event.id],
      });
    },

    completeTask: (event) => {
      const { byId } = get();
      const existing = byId[event.id];
      if (!existing) {
        return;
      }

      // Preserve an optimistic cancel: the daemon's cancellation reports a
      // "failed" terminal, which must not regress the user-visible "cancelled".
      const status =
        existing.status === "cancelled" && event.status === "failed"
          ? "cancelled"
          : event.status;

      set({
        byId: {
          ...byId,
          [event.id]: {
            ...existing,
            status,
            exitCode: event.exitCode,
            output: event.output,
            completedAt: event.completedAt,
          },
        },
      });
    },

    cancelTask: (id) => {
      const { byId } = get();
      const next = optimisticCancel(byId[id], LIFECYCLE_CONFIG);
      if (!next) {
        return;
      }

      set({ byId: { ...byId, [id]: next } });
    },

    restoreTaskStatus: (id, prev) => {
      const { byId } = get();
      const next = optimisticRestore(byId[id], prev, LIFECYCLE_CONFIG);
      if (!next) {
        return;
      }

      set({ byId: { ...byId, [id]: next } });
    },

    retireMissing: (activeIds, knownIds) => {
      const { byId } = get();
      const active = new Set(activeIds);
      const known = new Set(knownIds);
      let changed = false;
      const next = { ...byId };
      for (const entry of Object.values(byId)) {
        // Retire only tasks known before the snapshot and absent from it; a task
        // started while the fetch was in flight is in `byId` but not `known`, so
        // it is left running. The status guard (already-terminal) lives in
        // `optimisticRetire`.
        if (!known.has(entry.id) || active.has(entry.id)) {
          continue;
        }
        const retired = optimisticRetire(entry, LIFECYCLE_CONFIG);
        if (!retired) {
          continue;
        }
        next[entry.id] = retired;
        changed = true;
      }
      if (changed) {
        set({ byId: next });
      }
    },

    seedFromHistory: (entries) => {
      const { byId, orderedIds } = get();
      set(
        seedEntriesFromHistory({
          entries,
          byId,
          orderedIds,
          idOf: (entry) => entry.id,
          merge: mergeHistoryEntry,
        }),
      );
    },

    reset: () => set({ byId: {}, orderedIds: [] }),
  }),
);

export const useBackgroundTaskStore = createSelectors(
  useBackgroundTaskStoreBase,
);
