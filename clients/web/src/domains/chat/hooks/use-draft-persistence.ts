import { useEffect, useRef } from "react";

import { useChatSessionStore } from "@/domains/chat/chat-session-store";
import { useComposerStore } from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";

const AUTOSAVE_DEBOUNCE_MS = 300;

export function useDraftPersistence(): void {
  // --- Debounced autosave + unload flush -----------------------------------
  // Registered once; reads the latest state at fire time. Driven by
  // `store.subscribe` (not a reactive selector) so per-keystroke input changes
  // never re-render the host component.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const unsubscribe = useComposerStore.subscribe((state, prev) => {
      if (state.input === prev.input) {
        return;
      }
      // Capture key + value at change time so a mid-debounce conversation switch
      // can't mis-file this draft.
      const key = useConversationStore.getState().activeConversationId;
      const value = state.input;
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        if (
          key &&
          useConversationStore.getState().activeConversationId === key
        ) {
          useComposerStore.getState().saveDraft(key, value);
        }
      }, AUTOSAVE_DEBOUNCE_MS);
    });

    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      // previousConversationId stays in sync with the composer's content
      // because switchToConversation updates it after handleConversationSwitch
      // sets the new input. Falls back to activeConversationId for the
      // initial-load case where previousConversationId is still null.
      const key =
        useChatSessionStore.getState().previousConversationId ??
        useConversationStore.getState().activeConversationId;
      if (key) {
        useComposerStore
          .getState()
          .saveDraft(key, useComposerStore.getState().input);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flush();
      }
    };

    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      flush();
      if (timer) {
        clearTimeout(timer);
      }
      unsubscribe();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const activeConversationId = useConversationStore.use.activeConversationId();
  const didMountRestoreRef = useRef(false);
  useEffect(() => {
    if (!activeConversationId) {
      return;
    }
    if (didMountRestoreRef.current) {
      return;
    }
    didMountRestoreRef.current = true;
    useComposerStore.getState().restoreDraftIfEmpty(activeConversationId);
  }, [activeConversationId]);
}
