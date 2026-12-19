import { useEffect, useLayoutEffect, useRef } from "react";

import type { SetURLSearchParams } from "react-router";

import { hasAutoSendPromptState } from "@/utils/auto-send-prompt";

export interface UseAutoSendEffectsOptions {
  assistantId: string | null;
  activeConversationId: string | null;
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
  navigationState?: unknown;
  sendMessage: (
    content: string,
    attachments?: never[],
    opts?: { hidden?: boolean; scripted?: boolean },
  ) => Promise<void>;
  /**
   * Stage `content` in the composer for the user to send. Used for a
   * `?prompt=` that arrived without the in-app auto-send marker.
   */
  prefillComposer: (content: string) => void;
  /** Reads the staged pre-chat initial message from sessionStorage. */
  getPendingInitialMessage: () => string | undefined;
  getPendingInitialMessageHidden?: () => boolean;
}

export function useAutoSendEffects({
  assistantId,
  activeConversationId,
  searchParams,
  setSearchParams,
  navigationState,
  sendMessage,
  prefillComposer,
  getPendingInitialMessage,
  getPendingInitialMessageHidden,
}: UseAutoSendEffectsOptions): void {
  const getPendingInitialMessageRef = useRef(getPendingInitialMessage);
  useLayoutEffect(() => {
    getPendingInitialMessageRef.current = getPendingInitialMessage;
  });
  const getPendingInitialMessageHiddenRef = useRef(
    getPendingInitialMessageHidden,
  );
  useLayoutEffect(() => {
    getPendingInitialMessageHiddenRef.current = getPendingInitialMessageHidden;
  });
  // 1. URL ?prompt=: auto-send for in-app navigations, pre-fill otherwise.
  // Keyed by conversationId + prompt so the same text sent to different
  // draft conversations (e.g. repeated quick-input submissions) isn't deduped.
  const promptConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    const prompt = searchParams.get("prompt");
    if (!prompt || !activeConversationId) {
      return;
    }
    // A relay token makes each dispatch unique so repeated identical prompts
    // re-fire; one-shot callers (deep links, doc feedback) omit it and dedupe
    // on the prompt text.
    const relayToken = searchParams.get("relay");
    const key = `${activeConversationId}:${relayToken ?? prompt}`;
    if (promptConsumedRef.current === key) {
      return;
    }
    promptConsumedRef.current = key;
    // Only a navigation the app issued may send on the user's behalf. A URL
    // opened from outside the SPA carries no history state, so its prompt is
    // staged in the composer and the user presses send (or doesn't).
    const autoSend = hasAutoSendPromptState(navigationState);
    if (autoSend) {
      void sendMessage(prompt);
    } else {
      prefillComposer(prompt);
    }
    if (!relayToken || !autoSend) {
      setSearchParams(
        (prev) => {
          prev.delete("prompt");
          prev.delete("relay");
          return prev;
        },
        {
          replace: true,
          ...(navigationState !== undefined ? { state: navigationState } : {}),
        },
      );
    }
  }, [
    searchParams,
    setSearchParams,
    activeConversationId,
    sendMessage,
    prefillComposer,
    navigationState,
  ]);

  const initialMessageConsumedRef = useRef(false);
  useEffect(() => {
    if (
      initialMessageConsumedRef.current ||
      !assistantId ||
      !activeConversationId
    ) {
      return;
    }
    const message = getPendingInitialMessageRef.current();
    if (!message) {
      return;
    }
    initialMessageConsumedRef.current = true;
    const hidden = getPendingInitialMessageHiddenRef.current?.() ?? false;
    // Every message that reaches here is auto-sent by an onboarding flow, not
    // typed: the research prompt, the "Let's chat" kickoff greeting, or the
    // legacy pre-chat bootstrap. Marked unconditionally rather than keyed off
    // `hidden`, because the two are independent: the research prompt is
    // visible AND scripted.
    //
    // Note this is the pre-chat staged message only. The `?prompt=` auto-send
    // above is deliberately NOT marked: those are user-initiated (quick input,
    // a check-in CTA the user clicked), and the analytics classifier does not
    // treat them as scripted either.
    void sendMessage(message, [], { hidden, scripted: true });
  }, [activeConversationId, assistantId, sendMessage]);
}
