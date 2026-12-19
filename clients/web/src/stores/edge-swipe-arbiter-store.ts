import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";

interface EdgeSwipeArbiterState {
  backOwnerCount: number;
  openRowCount: number;
}

interface EdgeSwipeArbiterActions {
  registerBackOwner: () => void;
  unregisterBackOwner: () => void;
  registerOpenRow: () => void;
  unregisterOpenRow: () => void;
}

const useEdgeSwipeArbiterStoreBase = create<
  EdgeSwipeArbiterState & EdgeSwipeArbiterActions
>((set) => ({
  backOwnerCount: 0,
  openRowCount: 0,
  registerBackOwner: () =>
    set((state) => ({ backOwnerCount: state.backOwnerCount + 1 })),
  unregisterBackOwner: () =>
    set((state) => ({
      backOwnerCount: Math.max(0, state.backOwnerCount - 1),
    })),
  registerOpenRow: () =>
    set((state) => ({ openRowCount: state.openRowCount + 1 })),
  unregisterOpenRow: () =>
    set((state) => ({
      openRowCount: Math.max(0, state.openRowCount - 1),
    })),
}));

export const useEdgeSwipeArbiterStore = createSelectors(
  useEdgeSwipeArbiterStoreBase,
);
