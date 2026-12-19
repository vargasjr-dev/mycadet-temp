import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";

import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { requestComposerFocus } from "@/domains/chat/composer-focus";
import {
  isLiveVoiceSessionActive,
  restoreVoiceRoom,
  useLiveVoiceStore,
} from "@/domains/chat/voice/live-voice/live-voice-store";
import { requestVoiceStart } from "@/domains/chat/voice/live-voice/start-voice-request";
import { ensureMainWindowVisible } from "@/runtime/main-window";
import { consumeShareInbox, readShareInboxFiles } from "@/runtime/share-inbox";
import { useConversationStore } from "@/stores/conversation-store";
import { usePendingDeepLinkStore } from "@/stores/pending-deep-link-store";
import {
  keptAppId,
  navigateToConversation,
  navigateToNewConversation,
  revealConversationView,
} from "@/utils/conversation-navigation";
import { conversationIdForPath, routes } from "@/utils/routes";

export function useGlobalDeepLinkConsumer(): void {
  const navigate = useNavigate();
  const { pathname, search, hash, state } = useLocation();
  const navigateRef = useRef(navigate);
  useLayoutEffect(() => {
    navigateRef.current = navigate;
  });

  useBusSubscription("deeplink.send", ({ message }) => {
    void ensureMainWindowVisible();
    usePendingDeepLinkStore.getState().setPendingComposerMessage(message);
    navigateRef.current(routes.assistant);
  });

  const openThread = (threadId: string) => {
    if (threadId === useConversationStore.getState().activeConversationId) {
      revealConversationView(threadId);
      navigateRef.current(routes.conversation(threadId, keptAppId()));
      return;
    }
    navigateToConversation(navigateRef.current, threadId);
  };

  useBusSubscription("deeplink.openThread", ({ threadId }) => {
    void ensureMainWindowVisible();
    openThread(threadId);
  });

  // The iOS "Send Message to Chat" Shortcuts action. What happens to the
  // message depends on whether the shell proved an App Intent produced the
  // link (see the provenance note above the hook):
  //
  // - Proven: park a send request and land in the thread. The chat domain
  //   (`useDeepLinkThreadSend`) sends it once the target is confirmed to
  //   exist and pre-fills instead when it is not, so a stale picker id
  //   cannot mint a new conversation. Nothing sends from here directly.
  // - Unproven: pre-fill and focus, one tap from sent, exactly as before.
  useBusSubscription(
    "deeplink.sendToThread",
    ({ threadId, message, provenance }) => {
      void ensureMainWindowVisible();
      if (provenance === "intent") {
        usePendingDeepLinkStore
          .getState()
          .setPendingThreadSend(threadId, message);
        openThread(threadId);
        return;
      }
      usePendingDeepLinkStore.getState().setPendingComposerMessage(message);
      openThread(threadId);
      requestComposerFocus();
    },
  );

  useBusSubscription("deeplink.startVoice", ({ prompt, provenance }) => {
    void ensureMainWindowVisible();
    const session = useLiveVoiceStore.getState();
    if (isLiveVoiceSessionActive(session.state)) {
      // Text cannot become a turn in the running session (see the note above
      // the hook), and tearing the user out of their call over it would be
      // worse. Park it in `deeplink.send`'s one-shot store, which buys
      // exactly-once delivery: the chat domain consumes and clears, so no
      // re-render or reconnect replays it into the composer.
      if (prompt !== null) {
        usePendingDeepLinkStore.getState().setPendingComposerMessage(prompt);
      }
      restoreVoiceRoom();
      const target = session.startedConversationId ?? session.conversationId;
      if (target !== null) {
        openThread(target);
      } else {
        navigateRef.current(routes.assistant);
      }
      return;
    }
    // A prompt with no call in progress starts no session either way (the
    // protocol has no text turn; see the note above the hook). What happens
    // to the text depends on provenance:
    //
    // - Proven intent (Siri collected it on the user's explicit action):
    //   ask it as a text turn in a fresh conversation. `navigateToNewConversation`
    //   mints a *registered* draft and rides the `?prompt=` auto-send, the
    //   pathway quick input and the launch buttons use, so no target-integrity
    //   question arises. The answer is text, not speech, until JARVIS-1522
    //   gives the voice session a seed turn.
    // - Unproven: pre-fill and focus, one tap from sent.
    if (prompt !== null) {
      if (provenance === "intent") {
        navigateToNewConversation(navigateRef.current, { prompt });
        return;
      }
      usePendingDeepLinkStore.getState().setPendingComposerMessage(prompt);
      navigateRef.current(routes.assistant);
      requestComposerFocus();
      return;
    }
    // The chat, so the layout that registers the starter is mounted. The drain
    // mints the fresh conversation the session binds to and lands on it from
    // there, reading the ref because it navigates after its own awaits.
    navigateRef.current(routes.assistant);
    requestVoiceStart((to, options) => navigateRef.current(to, options), {
      entry: "deep_link",
    });
  });

  // The Home Screen widgets' New Chat buttons. `navigateToNewConversation` is
  // the same helper the in-app new-chat controls use, so the widget lands on a
  // registered draft with the composer focused rather than on a route the app
  // has no other way of reaching.
  useBusSubscription("deeplink.newChat", () => {
    void ensureMainWindowVisible();
    navigateToNewConversation(navigateRef.current);
  });

  // The Quick Actions widget's camera button. The camera input belongs to the
  // composer's attachment layer, which does not exist yet on a cold launch, so
  // the request is parked in the same one-shot inbox the voice start uses and
  // the composer drains it when it mounts (`useCameraDeepLink`).
  //
  // The landing has to be a route the composer *stays* mounted on, and a view
  // that mounts one at all. A composer already on screen keeps the photo in the
  // conversation the user is looking at, so the tap navigates nowhere and only
  // reveals the chat, which the full-screen app viewer would otherwise be
  // holding with `ChatMainPanel` swapped out (`ChatContentLayout`): the park
  // would sit there with no consumer, the tap would read as doing nothing, and
  // the camera would open by itself whenever the app was dismissed inside the
  // TTL. `revealConversationView` is the reveal `navigateToNewConversation`
  // runs below, so an app open beside the chat is kept either way. From
  // anywhere else the tap lands on a fresh draft, the same registered-draft
  // landing the New Chat button gets, silent because the tap was for the camera
  // and not for a new chat's flourish.
  useBusSubscription("deeplink.openCamera", () => {
    void ensureMainWindowVisible();
    // A named conversation only. The `/assistant` index mounts a composer too,
    // but `useConversationLoader` replace-navigates off it to a conversation
    // key on arrival, so a composer mounted there is remounted a beat later and
    // anything it holds in local state goes with it.
    const settledId = conversationIdForPath(pathname);
    let targetId: string;
    if (settledId !== null) {
      revealConversationView(settledId);
      // Re-navigating to the settled conversation is a no-op when the router
      // is at rest, and cancels any in-flight transition away from it that
      // would otherwise unmount the composer this park is addressed to. The
      // search and hash ride along so pending query-driven effects survive,
      // and the entry's state with them, so a recorded app return stands.
      navigateRef.current(
        { pathname: routes.conversation(settledId, keptAppId()), search, hash },
        { replace: true, state },
      );
      targetId = settledId;
    } else {
      targetId = navigateToNewConversation(navigateRef.current, {
        silent: true,
      });
    }
    // Addressed to the conversation the tap lands on rather than broadcast to
    // whichever composer wakes first. The draft branch above has only *started*
    // its route transition, so a composer on the outgoing route is still
    // mounted and would otherwise spend this one-shot park on a viewfinder the
    // navigation takes down with it, leaving the draft's composer nothing.
    usePendingDeepLinkStore.getState().setPendingCamera(targetId);
  });

  // The Home Screen widgets' unread chip and unread line. The list they point
  // at is owned by `ChatLayout`, which is not mounted on a cold launch and
  // never mounts on settings / logs / account routes, so the request is parked
  // the way the camera's is and the layout drains it (`chat-layout.tsx`).
  //
  // The navigation is skipped on a settled conversation route: the layout is
  // already mounted there, and re-navigating would push a history entry for no
  // change on screen. Everywhere else lands on the chat, and the drain holds
  // the park across the replace-navigation that landing runs on arrival.
  useBusSubscription("deeplink.openConversations", () => {
    void ensureMainWindowVisible();
    if (conversationIdForPath(pathname) === null) {
      navigateRef.current(routes.assistant);
    }
    usePendingDeepLinkStore.getState().setPendingConversationList();
  });

  useBusSubscription("deeplink.share", ({ inboxId }) => {
    void (async () => {
      const item = await consumeShareInbox(inboxId);
      if (item === null) {
        return;
      }
      const files = await readShareInboxFiles(item.files);
      void ensureMainWindowVisible();
      const text = item.text ?? "";
      if (item.destination.type === "new") {
        const draftId = navigateToNewConversation(navigateRef.current, {
          silent: true,
        });
        usePendingDeepLinkStore.getState().setPendingShareSend({
          threadId: draftId,
          isNewDraft: true,
          text,
          files,
        });
        return;
      }
      usePendingDeepLinkStore.getState().setPendingShareSend({
        threadId: item.destination.threadId,
        isNewDraft: false,
        text,
        files,
      });
      openThread(item.destination.threadId);
    })();
  });
}
