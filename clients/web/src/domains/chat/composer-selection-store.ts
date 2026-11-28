import { create } from "zustand";

import type { Autonomy } from "@/domains/chat/utils/composer-configuration";
import { createSelectors } from "@/utils/create-selectors";

/**
 * composer-selection-store — the shared seam for composer selection writes
 * (mode + autonomy).
 *
 * Relocated out of `useComposerConfiguration`'s hook-local state so selection
 * flows can be rewritten as standalone hooks that don't route through the
 * configuration object: a flow reads/writes the same optimistic/saving/revision
 * state here, and every surface displaying the selection (the configuration's
 * summary, the menu's controls) stays consistent no matter which flow wrote
 * last. The autonomy flow lives in `use-autonomy-selection.ts`; the mode flow
 * still rides `useComposerConfiguration`'s `select` until its own rewrite
 * lands, reading and writing this store the same way.
 */

export interface SelectionOptimistic {
  /** The scope the optimistic values belong to; a foreign scope's values are ignored. */
  scope: string;
  mode?: string;
  autonomy?: Autonomy;
}

export type SelectionKind = "mode" | "autonomy";

export interface ComposerSelectionState {
  optimistic: SelectionOptimistic;
  /** In-flight selection writes per scope — the draft-ready gate reads this. */
  saving: Record<string, number>;
  /** Per-kind monotonic counters: a selection's completion only clears its own optimistic write. */
  revisions: { mode: number; autonomy: number };
}

export interface ComposerSelectionActions {
  /** Mark a selection write as in flight: bumps the kind's revision and the scope's saving count. */
  beginSelection: (scope: string, kind: SelectionKind) => number;
  /** The write settled (either way): drops the scope's saving count. */
  endSelection: (scope: string, kind: SelectionKind) => void;
  /** Optimistically display the picked value for this scope, dropping any foreign scope's values. */
  setOptimistic: (
    scope: string,
    patch: { mode?: string; autonomy?: Autonomy },
  ) => void;
  /** Clear the kind's optimistic value when the write that owns the latest revision confirms. */
  clearOptimistic: (
    scope: string,
    kind: SelectionKind,
    revision: number,
  ) => boolean;
  /** Drop every optimistic value (scope change). */
  resetOptimistic: () => void;
}

type ComposerSelectionStore = ComposerSelectionState & ComposerSelectionActions;

const useComposerSelectionStoreBase = create<ComposerSelectionStore>()(
  (set, get) => ({
    optimistic: { scope: "" },
    saving: {},
    revisions: { mode: 0, autonomy: 0 },

    beginSelection: (scope, kind) => {
      const revision = get().revisions[kind] + 1;
      set((s) => ({
        revisions: { ...s.revisions, [kind]: revision },
        saving: {
          ...s.saving,
          [scope]: (s.saving[scope] ?? 0) + 1,
        },
      }));
      return revision;
    },

    endSelection: (scope) => {
      set((s) => ({
        saving: {
          ...s.saving,
          [scope]: Math.max(0, (s.saving[scope] ?? 1) - 1),
        },
      }));
    },

    setOptimistic: (scope, patch) => {
      set((s) => ({
        optimistic: {
          ...(s.optimistic.scope === scope ? s.optimistic : {}),
          scope,
          ...patch,
        },
      }));
    },

    clearOptimistic: (scope, kind, revision) => {
      if (get().revisions[kind] !== revision) {
        return false;
      }
      set((s) => ({
        optimistic: { ...s.optimistic, [kind]: undefined },
      }));
      return true;
    },

    resetOptimistic: () => {
      set({ optimistic: { scope: "" } });
    },
  }),
);

export const useComposerSelectionStore = createSelectors(
  useComposerSelectionStoreBase,
);
