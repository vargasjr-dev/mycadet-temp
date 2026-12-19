import type { GlobalThresholds } from "@/lib/threshold-api";

import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";

function addToSet<T>(prev: Set<T>, key: T): Set<T> {
  if (prev.has(key)) {
    return prev;
  }
  const next = new Set(prev);
  next.add(key);
  return next;
}

function removeFromSet<T>(prev: Set<T>, key: T): Set<T> {
  if (!prev.has(key)) {
    return prev;
  }
  const next = new Set(prev);
  next.delete(key);
  return next;
}

function removeMultipleFromSet<T>(prev: Set<T>, keys: T[]): Set<T> {
  const toRemove = keys.filter((k) => prev.has(k));
  if (toRemove.length === 0) {
    return prev;
  }
  const next = new Set(prev);
  for (const k of toRemove) {
    next.delete(k);
  }
  return next;
}

function deleteFromMap<K, V>(prev: Map<K, V>, key: K): Map<K, V> {
  if (!prev.has(key)) {
    return prev;
  }
  const next = new Map(prev);
  next.delete(key);
  return next;
}

// ---------------------------------------------------------------------------
// Draft-replacement storage
//
// `sessionStorage`, not `localStorage`: a replacement is only ever looked up
// for a history entry in the tab that recorded it, and another tab's entries
// would redirect a key this tab never retired.
// ---------------------------------------------------------------------------

/** The one `sessionStorage` key, exported so tests need not redeclare it. */
export const DRAFT_REPLACEMENTS_KEY = "cadet.draftReplacements";

/** Cap on recorded replacements, oldest dropped first. */
const MAX_DRAFT_REPLACEMENTS = 50;

function boundDraftReplacements(
  replacements: Map<string, string>,
): Map<string, string> {
  if (replacements.size <= MAX_DRAFT_REPLACEMENTS) {
    return replacements;
  }
  return new Map([...replacements].slice(-MAX_DRAFT_REPLACEMENTS));
}

/**
 * The replacements this tab has stored, as a map of draft id to server id.
 *
 * Empty when the key is absent or holds anything else, and when storage
 * refuses the read, which a private window does: a redirect that cannot be
 * looked up is the same as one that was never recorded.
 */
export function readStoredDraftReplacements(): Map<string, string> {
  try {
    const raw = sessionStorage.getItem(DRAFT_REPLACEMENTS_KEY);
    if (raw === null) {
      return new Map();
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return new Map();
    }
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    return boundDraftReplacements(new Map(entries));
  } catch {
    return new Map();
  }
}

/** Store the map, dropping the key entirely when it is empty. */
function writeStoredDraftReplacements(replacements: Map<string, string>): void {
  try {
    if (replacements.size === 0) {
      sessionStorage.removeItem(DRAFT_REPLACEMENTS_KEY);
      return;
    }
    sessionStorage.setItem(
      DRAFT_REPLACEMENTS_KEY,
      JSON.stringify(Object.fromEntries(replacements)),
    );
  } catch {
    // Storage refuses the write; the map in memory still serves this load.
  }
}

// ---------------------------------------------------------------------------
// State & Actions
// ---------------------------------------------------------------------------

export interface ConversationListState {
  activeConversationId: string | null;
  editingConversationId: string | null;
  processingConversationIds: Set<string>;
  processingSnapshots: Map<string, number | undefined>;
  attentionConversationIds: Set<string>;
  /**
   * Conversation ids minted by `createDraftConversationId()` that have not been
   * resolved against the server yet. A draft key is a client invention: nothing
   * exists under it until the first message is sent, so there is no history to
   * wait for and no transcript skeleton to show.
   *
   * Registered at the mint site and cleared once a send resolves the key (see
   * `use-send-message`). Session-scoped by design: a reload starts with an
   * empty set, so a key that survived in the URL is treated as a real
   * conversation and loads its history normally.
   */
  draftConversationIds: Set<string>;
  pendingDraftProfiles: Map<string, string>;
  pendingDraftAutonomy: Map<string, GlobalThresholds["interactive"]>;
  initializedDraftComposerIds: Set<string>;
  /**
   * Draft ids a first send re-keyed, mapped to the id the server assigned.
   *
   * History entries pushed while the conversation was still a draft go on
   * naming the draft id, and the daemon never had a row under it: selecting it
   * lands an empty transcript on a dead key. `useConversationLoader` reads this
   * to redirect such an entry onto its row instead.
   *
   * Lives as long as the tab's history does, which is why it is stored in
   * `sessionStorage` rather than held only in memory: a reload keeps both the
   * entry naming the draft and the marker that returns to it, so the mapping
   * that resolves one onto the other has to outlive the load too. A new tab
   * starts with none, and nothing here outlives the tab.
   */
  draftReplacements: Map<string, string>;
}

export interface ConversationListActions {
  // --- Active / editing conversation id ---
  setActiveConversationId: (conversationId: string | null) => void;
  setEditingConversationId: (conversationId: string | null) => void;

  // --- Processing conversation ids (and their snapshots, kept atomic) ---
  addProcessingConversationId: (
    conversationId: string,
    snapshot?: number,
  ) => void;
  markConversationProcessing: (
    conversationId: string,
    snapshot?: number,
  ) => void;
  removeProcessingConversationId: (conversationId: string) => void;
  removeMultipleProcessingConversationIds: (conversationIds: string[]) => void;
  transferProcessingConversationId: (
    oldConversationId: string,
    newConversationId: string,
  ) => void;

  // --- Attention conversation ids ---
  addAttentionConversationId: (conversationId: string) => void;
  removeAttentionConversationId: (conversationId: string) => void;

  // --- Draft conversation ids ---
  registerDraftConversationId: (conversationId: string) => void;
  /** Drop the draft mark once the key resolves server-side (no-op when absent). */
  clearDraftConversationId: (conversationId: string) => void;

  // --- Draft replacements ---
  /**
   * Record the id a send assigned a draft. A draft the server kept the id of
   * records nothing: the entries naming it name a row that exists, and a
   * self-mapping would redirect onto itself.
   */
  recordDraftReplacement: (draftId: string, serverId: string) => void;

  // --- Pending draft profiles ---
  setPendingDraftProfile: (conversationId: string, profile: string) => void;
  /** Remove the stash for a single conversation id (no-op when absent). */
  initializeDraftComposer: (id: string) => void;
  setPendingDraftAutonomy: (
    id: string,
    threshold: GlobalThresholds["interactive"],
  ) => void;
  clearPendingDraftAutonomy: (id: string) => void;
  clearPendingDraftProfile: (conversationId: string) => void;

  // --- Compound ---
  graduateProcessingConversationId: (
    conversationId: string,
    hasPendingInteraction: boolean,
  ) => void;

  // --- Reset ---
  reset: () => void;
}

type ConversationListStore = ConversationListState & ConversationListActions;

const INITIAL_STATE: ConversationListState = {
  activeConversationId: null,
  editingConversationId: null,
  processingConversationIds: new Set(),
  processingSnapshots: new Map(),
  attentionConversationIds: new Set(),
  draftConversationIds: new Set(),
  pendingDraftProfiles: new Map(),
  pendingDraftAutonomy: new Map(),
  initializedDraftComposerIds: new Set(),
  draftReplacements: readStoredDraftReplacements(),
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useConversationStore = createSelectors(
  create<ConversationListStore>((set, get) => ({
    ...INITIAL_STATE,

    // --- Active / editing conversation id ---

    setActiveConversationId: (conversationId) => {
      set({ activeConversationId: conversationId });
    },

    setEditingConversationId: (conversationId) => {
      set({ editingConversationId: conversationId });
    },

    // --- Processing conversation ids ---

    addProcessingConversationId: (conversationId, snapshot) => {
      const { processingConversationIds, processingSnapshots } = get();
      const nextSnapshots = new Map(processingSnapshots);
      nextSnapshots.set(conversationId, snapshot);
      set({
        processingConversationIds: addToSet(
          processingConversationIds,
          conversationId,
        ),
        processingSnapshots: nextSnapshots,
      });
    },

    markConversationProcessing: (conversationId, snapshot) => {
      const { processingConversationIds, processingSnapshots } = get();
      const alreadyInSet = processingConversationIds.has(conversationId);
      const alreadyHasSnapshot = processingSnapshots.has(conversationId);
      if (alreadyInSet && alreadyHasSnapshot) {
        return;
      }
      const nextSnapshots = alreadyHasSnapshot
        ? processingSnapshots
        : new Map(processingSnapshots).set(conversationId, snapshot);
      set({
        processingConversationIds: alreadyInSet
          ? processingConversationIds
          : addToSet(processingConversationIds, conversationId),
        processingSnapshots: nextSnapshots,
      });
    },

    removeProcessingConversationId: (conversationId) => {
      set({
        processingConversationIds: removeFromSet(
          get().processingConversationIds,
          conversationId,
        ),
        processingSnapshots: deleteFromMap(
          get().processingSnapshots,
          conversationId,
        ),
      });
    },

    removeMultipleProcessingConversationIds: (conversationIds) => {
      const { processingConversationIds, processingSnapshots } = get();
      let nextSnapshots = processingSnapshots;
      for (const id of conversationIds) {
        nextSnapshots = deleteFromMap(nextSnapshots, id);
      }
      set({
        processingConversationIds: removeMultipleFromSet(
          processingConversationIds,
          conversationIds,
        ),
        processingSnapshots: nextSnapshots,
      });
    },

    transferProcessingConversationId: (
      oldConversationId,
      newConversationId,
    ) => {
      const { processingConversationIds, processingSnapshots } = get();
      if (!processingConversationIds.has(oldConversationId)) {
        return;
      }
      const nextIds = new Set(processingConversationIds);
      nextIds.delete(oldConversationId);
      nextIds.add(newConversationId);
      const nextSnapshots = new Map(processingSnapshots);
      const snapshot = nextSnapshots.get(oldConversationId);
      nextSnapshots.delete(oldConversationId);
      nextSnapshots.set(newConversationId, snapshot);
      set({
        processingConversationIds: nextIds,
        processingSnapshots: nextSnapshots,
      });
    },

    // --- Attention conversation ids ---

    addAttentionConversationId: (conversationId) => {
      set({
        attentionConversationIds: addToSet(
          get().attentionConversationIds,
          conversationId,
        ),
      });
    },

    removeAttentionConversationId: (conversationId) => {
      set({
        attentionConversationIds: removeFromSet(
          get().attentionConversationIds,
          conversationId,
        ),
      });
    },

    // --- Draft conversation ids ---

    registerDraftConversationId: (conversationId) => {
      set({
        draftConversationIds: addToSet(
          get().draftConversationIds,
          conversationId,
        ),
      });
    },

    clearDraftConversationId: (conversationId) => {
      set({
        draftConversationIds: removeFromSet(
          get().draftConversationIds,
          conversationId,
        ),
      });
    },

    // --- Draft replacements ---

    recordDraftReplacement: (draftId, serverId) => {
      const current = get().draftReplacements;
      if (draftId === serverId || current.get(draftId) === serverId) {
        return;
      }
      const next = boundDraftReplacements(
        new Map(current).set(draftId, serverId),
      );
      set({ draftReplacements: next });
      writeStoredDraftReplacements(next);
    },

    // --- Pending draft profiles ---

    setPendingDraftProfile: (conversationId, profile) => {
      const current = get().pendingDraftProfiles;
      if (current.get(conversationId) === profile) {
        return;
      }
      set({
        pendingDraftProfiles: new Map(current).set(conversationId, profile),
      });
    },

    initializeDraftComposer: (id) => {
      set({
        initializedDraftComposerIds: new Set(
          get().initializedDraftComposerIds,
        ).add(id),
      });
    },
    setPendingDraftAutonomy: (id, threshold) => {
      if (get().pendingDraftAutonomy.get(id) === threshold) {
        return;
      }
      set({
        pendingDraftAutonomy: new Map(get().pendingDraftAutonomy).set(
          id,
          threshold,
        ),
      });
    },
    clearPendingDraftAutonomy: (id) => {
      set({
        pendingDraftAutonomy: deleteFromMap(get().pendingDraftAutonomy, id),
      });
    },

    clearPendingDraftProfile: (conversationId) => {
      const current = get().pendingDraftProfiles;
      // No-op when absent so subscribers don't re-render needlessly. Scoped to
      // a single id so a send (or promotion) that resolves after the user moved
      // to another draft can't wipe the newer draft's selection.
      if (!current.has(conversationId)) {
        return;
      }
      const next = new Map(current);
      next.delete(conversationId);
      set({ pendingDraftProfiles: next });
    },

    // --- Compound ---

    graduateProcessingConversationId: (
      conversationId,
      hasPendingInteraction,
    ) => {
      set((state) => ({
        processingConversationIds: removeFromSet(
          state.processingConversationIds,
          conversationId,
        ),
        processingSnapshots: deleteFromMap(
          state.processingSnapshots,
          conversationId,
        ),
        attentionConversationIds: hasPendingInteraction
          ? addToSet(state.attentionConversationIds, conversationId)
          : state.attentionConversationIds,
      }));
    },

    // --- Reset ---

    reset: () => {
      writeStoredDraftReplacements(new Map());
      set({
        ...INITIAL_STATE,
        processingConversationIds: new Set(),
        processingSnapshots: new Map(),
        attentionConversationIds: new Set(),
        draftConversationIds: new Set(),
        pendingDraftProfiles: new Map(),
        pendingDraftAutonomy: new Map(),
        initializedDraftComposerIds: new Set(),
        draftReplacements: new Map(),
      });
    },
  })),
);
