import { dispatchOpenUrl } from "@/domains/chat/utils/oauth-popup-links";
import { canHandleForegroundDirective } from "@/runtime/window-attention";
import { getSettingsRouteForClientTab } from "@/utils/settings-navigation";

import { recordDiagnostic } from "@/lib/diagnostics";
import { routes } from "@/utils/routes";
import { submitSurfaceAction } from "@/domains/chat/api/surfaces";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";
import { useConversationStore } from "@/stores/conversation-store";
import { isChannelSetupType, useViewerStore } from "@/stores/viewer-store";
import {
  keptAppId,
  revealConversationView,
} from "@/utils/conversation-navigation";
import { getAssistantName } from "@/stores/resolved-assistant-store";
import { useSubagentStore } from "@/domains/chat/subagent-store";
import { useWorkflowStore } from "@/domains/chat/workflow-store";
import type { StreamHandlerContext } from "@/domains/chat/utils/stream-handlers/types";
import type {
  NavigateSettingsEvent,
  OpenConversationEvent,
  OpenPanelEvent,
  OpenUrlEvent,
} from "@mycadet/assistant-api";

export function handleOpenUrl(
  event: OpenUrlEvent,
  ctx: StreamHandlerContext,
): void {
  if (!canHandleForegroundDirective(ctx.isNative)) {
    return;
  }

  const outcome = dispatchOpenUrl(event.url, {
    isNative: ctx.isNative,
    push: ctx.router.push,
  });

  if (outcome.kind === "invalid") {
    ctx.setError({
      message: "This link cannot be opened from the web app.",
    });
    return;
  }

  if (outcome.kind === "blocked") {
    // The notice's action button re-opens from a real click.
    ctx.setNotice({
      message:
        "Your browser blocked a page the assistant tried to open. Use the button to open it.",
      actionUrl: outcome.url,
    });
  }
}

export function handleOpenConversation(
  event: OpenConversationEvent,
  ctx: StreamHandlerContext,
): void {
  if (!canHandleForegroundDirective(ctx.isNative)) {
    return;
  }

  if (event.focus === false) {
    return;
  }
  revealConversationView(event.conversationId);
  if (
    event.conversationId !==
    useConversationStore.getState().activeConversationId
  ) {
    useSubagentStore.getState().reset();
    useWorkflowStore.getState().reset();
  }
  useConversationStore.getState().setActiveConversationId(event.conversationId);
  ctx.router.push(routes.conversation(event.conversationId, keptAppId()));
}

export function handleNavigateSettings(
  event: NavigateSettingsEvent,
  ctx: StreamHandlerContext,
): void {
  if (!canHandleForegroundDirective(ctx.isNative)) {
    return;
  }

  const route = getSettingsRouteForClientTab(event.tab);
  if (!route) {
    ctx.setError({ message: `Unknown settings tab: ${event.tab}` });
    return;
  }
  ctx.router.push(route);
}

/**
 * Report whether this client actually opened the requested panel. The daemon
 * holds the emitting `ui_show` tool call open until a client acks (or its
 * timeout elapses), so a missed or failed open surfaces as a tool error
 * instead of the model announcing a panel the user cannot see. Daemons that
 * emit `open_panel` without a `surfaceId` expect no acknowledgment.
 */
function reportOpenPanelOutcome(
  event: OpenPanelEvent,
  ctx: StreamHandlerContext,
  outcome: "ack" | "nack",
  reason?: string,
): void {
  if (!event.surfaceId) {
    return;
  }
  const assistantId = ctx.streamContext?.assistantId;
  if (!assistantId) {
    return;
  }
  void submitSurfaceAction(
    assistantId,
    event.surfaceId,
    outcome,
    reason ? { reason } : undefined,
    event.conversationId,
  );
}

export function handleOpenPanel(
  event: OpenPanelEvent,
  ctx: StreamHandlerContext,
): void {
  if (!canHandleForegroundDirective(ctx.isNative)) {
    return;
  }

  if (event.panelType !== "channel_setup") {
    reportOpenPanelOutcome(event, ctx, "nack", "unknown_panel_type");
    return;
  }

  const rawChannel =
    typeof event.data?.channel === "string" ? event.data.channel : undefined;
  // Narrower than the setup-channel list: this drawer is a credential form,
  // and a channel without one has nothing to render. An id naming such a
  // channel falls back rather than opening a panel that would show another
  // channel's connected copy over an empty body.
  const channel =
    rawChannel && isChannelSetupType(rawChannel) ? rawChannel : "slack";
  const streamAssistantId = ctx.assistantId;
  if (!streamAssistantId) {
    recordDiagnostic("open_panel_failed", {
      panelType: event.panelType,
      reason: "no_active_assistant",
      conversationId: event.conversationId,
    });
    reportOpenPanelOutcome(event, ctx, "nack", "no_active_assistant");
    return;
  }
  // The identity store carries the assistant's self-chosen name from
  // IDENTITY.md; the shell-stamped name can be a placeholder
  // (e.g. "New Assistant"), so it is only a fallback.
  const identityName = useAssistantIdentityStore.getState().name;
  const assistantName =
    identityName?.trim() ||
    (streamAssistantId === useAssistantIdentityStore.getState().assistantId
      ? getAssistantName()
      : undefined) ||
    "Assistant";
  useViewerStore.getState().openChannelSetup({
    channel,
    assistantId: streamAssistantId,
    assistantName,
    conversationId: event.conversationId,
  });
  reportOpenPanelOutcome(event, ctx, "ack");
}
