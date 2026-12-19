import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";

interface CommandPaletteState {
  isOpen: boolean;
}

interface CommandPaletteActions {
  open: () => void;
  close: () => void;
  toggle: () => void;
}

type CommandPaletteStore = CommandPaletteState & CommandPaletteActions;

const useCommandPaletteStoreBase = create<CommandPaletteStore>((set, get) => ({
  isOpen: false,
  open: () => set({ isOpen: true }),
  close: () => set({ isOpen: false }),
  toggle: () => set({ isOpen: !get().isOpen }),
}));

export const useCommandPaletteStore = createSelectors(
  useCommandPaletteStoreBase,
);
