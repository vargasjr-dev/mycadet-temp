import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";
import { AllowlistOption } from "@mycadet/assistant-api";
import { ScopeOption } from "@mycadet/assistant-api";
import type {
  TrustRuleItem,
  TrustRuleRisk,
  TrustRuleSuggestion,
} from "@/types/trust-rules";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Context for the trust-rule editor modal. */
export interface RuleEditorContext {
  requestId: string;
  toolName: string;
  riskLevel: TrustRuleRisk;
  allowlistOptions: AllowlistOption[];
  scopeOptions: ScopeOption[];
  commandText: string;
  commandDescription: string;
  existingRule?: TrustRuleItem;
  suggestion?: TrustRuleSuggestion;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface RuleEditorState {
  showRuleEditor: boolean;
  ruleEditorContext: RuleEditorContext | null;
  isSavingRule: boolean;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export interface RuleEditorActions {
  openRuleEditor: (context: RuleEditorContext) => void;
  updateRuleEditorContext: (patch: Partial<RuleEditorContext>) => void;
  setIsSavingRule: (saving: boolean) => void;
  dismissRuleEditor: () => void;
  /**
   * Abort any in-flight suggestion fetch. Called when the editor is
   * dismissed or reopened so a stale suggestion can't land.
   */
  abortSuggestion: () => void;
  /**
   * Register a new AbortController for the current suggestion fetch.
   * Returns the controller so callers can check its signal.
   */
  newSuggestionController: () => AbortController;
}

export type RuleEditorStore = RuleEditorState & RuleEditorActions;

// ---------------------------------------------------------------------------
// Module-level abort controller
// ---------------------------------------------------------------------------

let suggestionAbortController: AbortController | null = null;

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const INITIAL_STATE: RuleEditorState = {
  showRuleEditor: false,
  ruleEditorContext: null,
  isSavingRule: false,
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const useRuleEditorStoreBase = create<RuleEditorStore>()((set, get) => ({
  ...INITIAL_STATE,

  openRuleEditor: (context) =>
    set({ showRuleEditor: true, ruleEditorContext: context }),

  updateRuleEditorContext: (patch) => {
    const current = get().ruleEditorContext;
    if (current) {
      set({ ruleEditorContext: { ...current, ...patch } });
    }
  },

  setIsSavingRule: (saving) => set({ isSavingRule: saving }),

  dismissRuleEditor: () => {
    suggestionAbortController?.abort();
    suggestionAbortController = null;
    set({ showRuleEditor: false, ruleEditorContext: null });
  },

  abortSuggestion: () => {
    suggestionAbortController?.abort();
    suggestionAbortController = null;
  },

  newSuggestionController: () => {
    suggestionAbortController?.abort();
    const controller = new AbortController();
    suggestionAbortController = controller;
    return controller;
  },
}));

export const useRuleEditorStore = createSelectors(useRuleEditorStoreBase);
