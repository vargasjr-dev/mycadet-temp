import { createDraftConversationId } from "@/domains/chat/utils/conversation-selection";
import { useConversationStore } from "@/stores/conversation-store";
import { autoSendPromptState } from "@/utils/auto-send-prompt";
import {
  closeAppRoute,
  currentPathname,
  exitAppSplit,
  keepOpenAppBesideConversation,
  keptAppId,
  type PathNavigate,
} from "@/utils/conversation-navigation";
import { conversationIdForPath, routes } from "@/utils/routes";

export interface AppViewerActionContext {
  /** Navigation from the route component, keeping this module framework-agnostic. */
  navigate: PathNavigate;
  /** Side-by-side has no mobile layout, so `set_view: "split"` is ignored when true. */
  isMobile: boolean;
  /** The current entry's history state, holding the entry the app was opened from. */
  state?: unknown;
}

function relayPrompt(
  ctx: AppViewerActionContext,
  data?: Record<string, unknown>,
): void {
  const prompt = typeof data?.prompt === "string" ? data.prompt : "";
  if (!prompt) {
    return;
  }

  let conversationId: string | null;
  if (data?.conversation === "new") {
    conversationId = createDraftConversationId();
    useConversationStore.getState().setActiveConversationId(conversationId);
  } else {
    conversationId = useConversationStore.getState().activeConversationId;
  }
  if (!conversationId) {
    return;
  }

  const staysOnEntry =
    conversationId === conversationIdForPath(currentPathname());
  ctx.navigate(
    routes.conversationWithPrompt(
      conversationId,
      prompt,
      crypto.randomUUID(),
      keptAppId(),
    ),
    {
      replace: true,
      state: autoSendPromptState(staysOnEntry ? ctx.state : undefined),
    },
  );
}

/**
 * Select `conversationId` and land on it, keeping an open app beside it
 * rather than dismissing the app for the chat.
 */
function goToConversation(
  ctx: AppViewerActionContext,
  conversationId: string,
): void {
  useConversationStore.getState().setActiveConversationId(conversationId);
  keepOpenAppBesideConversation(conversationId);
  ctx.navigate(routes.conversation(conversationId, keptAppId()));
}

function openConversation(
  ctx: AppViewerActionContext,
  data?: Record<string, unknown>,
): void {
  const conversationId =
    typeof data?.conversationId === "string" ? data.conversationId : "";
  if (!conversationId) {
    return;
  }
  goToConversation(ctx, conversationId);
}

function setView(
  ctx: AppViewerActionContext,
  data?: Record<string, unknown>,
): void {
  switch (data?.view) {
    case "chat":
      closeAppRoute(ctx.navigate, { state: ctx.state });
      return;
    case "full":
      exitAppSplit();
      return;
    case "split": {
      if (ctx.isMobile) {
        return;
      }
      const conversationId =
        useConversationStore.getState().activeConversationId;
      if (conversationId) {
        keepOpenAppBesideConversation(conversationId);
        return;
      }
      // Split view is a chat beside the app, so it needs a conversation to
      // put there.
      goToConversation(ctx, createDraftConversationId());
      return;
    }
    default:
      return;
  }
}

export function handleAppViewerAction(
  ctx: AppViewerActionContext,
  actionId: string,
  data?: Record<string, unknown>,
): void {
  if (actionId === "relay_prompt") {
    relayPrompt(ctx, data);
  } else if (actionId === "open_conversation") {
    openConversation(ctx, data);
  } else if (actionId === "set_view") {
    setView(ctx, data);
  }
}
