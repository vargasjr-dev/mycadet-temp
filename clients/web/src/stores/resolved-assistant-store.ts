import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";
import { readInjectedConfig } from "@/lib/injected-config";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";

interface ResolvedAssistantState {
  /** The id of the one assistant this surface serves; empty pre-projection. */
  assistantId: string;
}

interface ResolvedAssistantActions {
  /**
   * Stamp (or replace) the served assistant's id. Replacing the shell
   * (`resetAssistant`) is the projection's job and the test reset's; a
   * production surface never clears the store.
   */
  setAssistantId: (assistantId: string) => void;
  resetAssistant: () => void;
}

const useResolvedAssistantStoreBase = create<
  ResolvedAssistantState & ResolvedAssistantActions
>()((set) => ({
  assistantId: readInjectedConfig().assistantId,
  setAssistantId: (assistantId) => set({ assistantId }),
  resetAssistant: () => set({ assistantId: "" }),
}));

export const useResolvedAssistantStore = createSelectors(
  useResolvedAssistantStoreBase,
);

/** Non-reactive read of the served assistant's id. */
export function getActiveAssistantId(): string {
  return useResolvedAssistantStoreBase.getState().assistantId;
}

function nonEmptyString(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Name the shell injected at boot, when the config carries one. */
export function getAssistantName(): string | undefined {
  return nonEmptyString(readInjectedConfig().assistantName);
}

/** Live persona name when hydrated, else the name the shell injected. */
export function getAssistantDisplayName(): string | undefined {
  const live = useAssistantIdentityStore.getState().name?.trim();
  return live || getAssistantName();
}
