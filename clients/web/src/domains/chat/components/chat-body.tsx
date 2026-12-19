import { useLayoutEffect, type DragEventHandler, type ReactNode } from "react";

import { Paperclip } from "lucide-react";

import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import { useBannerVisibilityStore } from "@/stores/banner-visibility-store";
import { ChatColumn } from "@/domains/chat/components/chat-column";
import { AcpConnectSlot } from "@/domains/chat/components/acp-connect-slot";
import { QuestionPromptSlot } from "@/domains/chat/components/question-prompt-slot";
import { StagedQuotesStrip } from "@/domains/chat/components/staged-quotes-strip";
import {
  ChatScrollArea,
  type ChatScrollAreaProps,
} from "@/domains/chat/components/chat-scroll-area";
import { ScrollToLatestButton } from "@/domains/chat/components/scroll-to-latest-button";
import {
  RefreshFeedbackPill,
  type RefreshFeedback,
} from "@/domains/chat/refresh-feedback-pill";
import { Notice, type NoticeTone } from "@mycadet/design-library";
import { useTranslation } from "@/i18n";

export interface ChatBodyDragHandlers {
  onDragEnter: DragEventHandler<HTMLDivElement>;
  onDragOver: DragEventHandler<HTMLDivElement>;
  onDragLeave: DragEventHandler<HTMLDivElement>;
  onDrop: DragEventHandler<HTMLDivElement>;
}

export interface ChatBodyProps {
  variant: "main" | "side-panel";

  /** Props forwarded to {@link ChatScrollArea}. */
  scrollAreaProps: ChatScrollAreaProps;

  /**
   * The composer element to render below the scroll area. The orchestrator
   * builds `<ChatComposer …/>` with explicit props and passes it as a node;
   * `ChatBody` only positions it.
   */
  composerSlot: ReactNode;

  /** Alternative content above the same mounted composer stack. */
  documentSlot?: ReactNode;
  /** Selects the visible region while keeping both content trees mounted. */
  documentPresentation?: "document" | "conversation";
  onViewConversation?: () => void;
  /** Optional navigation beside the composer, such as reopening a document. */
  sessionNavigationSlot?: ReactNode;

  /**
   * Optional CSS length reserved at the bottom of the panel (applied as
   * `padding-bottom` on the outer container). Used on mobile while the app
   * overlay is minimized to its strip: the strip overlays the bottom of the
   * chat, so the composer lifts above it instead of hiding underneath.
   */
  bottomInset?: string;

  /** Drag handlers attached to the outer container for attachment drag-and-drop. */
  dragHandlers: ChatBodyDragHandlers;
  /** True when an attachment drag is active; shows a drop-target overlay. */
  isAttachmentDragOver: boolean;

  /** True when the "Go to Newest" pill should be shown above the composer. */
  showScrollToLatest: boolean;
  /** Click handler for the "Go to Newest" pill. */
  onScrollToLatest: () => void;
  isAssistantBusy?: boolean;

  /** Active refresh-feedback pill, or `null` when no pill is shown. */
  refreshFeedback: RefreshFeedback | null;
  /** Dismiss handler for {@link refreshFeedback}. */
  onDismissRefreshFeedback: () => void;
  /** Retry handler for {@link refreshFeedback}. */
  onRetryRefresh: () => void;

  /** Generic chat notice rendered above the composer, or `null` when none. */
  genericChatError: {
    message: string;
    actions?: ReactNode;
    tone?: NoticeTone;
  } | null;
  /**
   * Dismiss handler for {@link genericChatError}. When provided, the banner
   * renders the notice's own dismiss control, leaving the actions row to the
   * error's own actions (typically "Go to Doctor").
   */
  onDismissChatError?: () => void;

  /**
   * Optional pre-rendered banner stack (mobile-app nudge / GitHub / Discord)
   * rendered in flow directly above the composer, so the flex column sizes
   * the transcript around it. Omitted by the app-editing side panel.
   * While mounted (non-empty state), visibility is mirrored into the shared
   * banner-visibility store so activation surfaces stay mutually exclusive.
   */
  bannerSlot?: ReactNode;

  /**
   * Optional pre-rendered queued-messages drawer rendered inside the
   * max-width wrapper above the composer. Omitted by the app-editing
   * side panel.
   */
  queuedDrawerSlot?: ReactNode;

  /**
   * Optional pre-rendered footer rendered inside the max-width wrapper
   * immediately above the composer.
   */
  channelFooterSlot?: ReactNode;

  /**
   * Optional contextual chips for the app-editing side panel, rendered
   * inside the max-width wrapper directly below the composer. The parent
   * passes `undefined` everywhere else. Rendered as a slot (like
   * {@link bannerSlot}) so `ChatBody` stays agnostic of the chip data
   * model.
   */
  startersSlot?: ReactNode;

  /**
   * Optional per-chat plugin-selection pills rendered inside the max-width
   * wrapper directly below the composer and above {@link startersSlot}.
   * Visible only on the empty state; the parent passes `undefined` once
   * messages arrive. Rendered as a slot (like {@link startersSlot}) so
   * `ChatBody` stays agnostic of the plugin data model. While the soft
   * keyboard is open the row fades out and collapses its reserved height
   * (kept mounted) so the composer, not the plugin row, docks to the
   * keyboard edge.
   */

  /**
   * Top-center floating row of active background-process overlays (subagents,
   * ACP runs, workflows, background tasks), shown independent of scroll
   * position. The caller builds this from the process registry and passes it
   * only when at least one process is active; each overlay self-gates on its
   * own active ids. Omitting it (or passing `undefined`) keeps the row from
   * mounting.
   */
  activeProcessOverlaysSlot?: ReactNode;
}

export function ChatBody({
  variant,
  scrollAreaProps,
  composerSlot,
  documentSlot,
  documentPresentation = "document",
  onViewConversation,
  sessionNavigationSlot,
  bottomInset,
  dragHandlers,
  isAttachmentDragOver,
  showScrollToLatest,
  onScrollToLatest,
  isAssistantBusy = false,
  refreshFeedback,
  onDismissRefreshFeedback,
  onRetryRefresh,
  genericChatError,
  onDismissChatError,
  bannerSlot,
  queuedDrawerSlot,
  channelFooterSlot,
  startersSlot,
  activeProcessOverlaysSlot,
}: ChatBodyProps) {
  const { t } = useTranslation("chat");
  const showingDocument =
    documentSlot != null && documentPresentation === "document";
  const isEmptyState = !showingDocument && scrollAreaProps.showEmptyState;
  const keyboardOpen = useKeyboardOpen();
  // Banners (app-download nudge, GitHub star, Discord) show once the user
  // sends a message and the empty state clears. They stay out of the empty
  // state, where the outer container centers greeting + composer + starters
  // as one group and a banner above the composer would split it.
  const bannerRendered =
    !showingDocument && !isEmptyState && Boolean(bannerSlot);

  // When the empty state is visible, center greeting + composer + starters
  // as one group. `safe center` falls back to start-alignment when the
  // content overflows the container. `overflow-y-auto` enables scrolling
  // in that overflow case.
  const baseClass =
    variant === "main"
      ? "relative flex min-h-0 flex-1 flex-col"
      : "relative flex h-full min-h-0 flex-col";

  // The undocked empty state bottom-anchors while the soft keyboard is open
  // and nothing at all sits below the composer, so the composer reaches the
  // keyboard edge; with content down there it stays centered and lets the
  // scroll container handle the overflow. The predicate reads the slot
  // itself rather than any "still loading" flag, because the slot is exactly
  // what would occupy that space. The docked branch answers the same
  // question on `groupClass` below, where its dock collapses instead.
  const nonDockedAlignmentClass =
    keyboardOpen && startersSlot == null
      ? "justify-end"
      : "[justify-content:safe_center]";

  // On the empty state the outer container is a plain scroll container.
  // Group alignment lives on an inner `min-h-full` wrapper: alignment
  // directly on the scroll container would make end-aligned content taller
  // than the viewport overflow past the START edge, where scrolling cannot
  // reach, leaving the greeting unreachable on short viewports while the
  // keyboard is open.
  const outerClass = isEmptyState ? `${baseClass} overflow-y-auto` : baseClass;

  // The composer lives at outer > inner > group > stack in every branch, so
  // flipping empty/active does not remount it and drop textarea focus.
  // Empty: inner is the centered column and the group shrink-wraps.
  // Active: both are flex-1 min-h-0 so the transcript still fills.
  const innerClass = isEmptyState
    ? `flex min-h-full flex-col ${nonDockedAlignmentClass}`
    : "flex min-h-0 flex-1 flex-col";

  const groupClass = isEmptyState
    ? "flex flex-col"
    : "flex min-h-0 flex-1 flex-col";

  const registerVisibleBanner =
    useBannerVisibilityStore.use.registerVisibleBanner();
  const unregisterVisibleBanner =
    useBannerVisibilityStore.use.unregisterVisibleBanner();
  useLayoutEffect(() => {
    if (!bannerRendered) {
      return;
    }
    registerVisibleBanner();
    return unregisterVisibleBanner;
  }, [bannerRendered, registerVisibleBanner, unregisterVisibleBanner]);

  // Composer stack stays at the same tree position across empty→active so
  // React preserves its state (focus, draft text, attachments) and iOS
  // Safari does not blur the input on first send (LUM-1506 / LUM-1516).
  // `trailingStarters` is the app-editing side panel's contextual chips,
  // rendered directly below the composer.
  const renderComposerStack = (trailingStarters: ReactNode) => (
    // The banner is a flow child here because it is an opaque full-width
    // card that always occupies its own height: the `flex-1` scroll area
    // then gives back exactly that height at every viewport size, with
    // nothing measured. The pill is the opposite and floats, so it anchors
    // to the top of this group to clear the banner.
    <div className="relative">
      {showScrollToLatest && !isEmptyState && !showingDocument && (
        <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 flex justify-center">
          <div className="pointer-events-auto pb-2.5">
            <ScrollToLatestButton
              onClick={onScrollToLatest}
              isAssistantBusy={isAssistantBusy}
            />
          </div>
        </div>
      )}
      {bannerRendered && bannerSlot}
      <ChatColumn
        className="relative pt-1 pb-2 sm:pb-0"
        overlay={
          refreshFeedback && (
            <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 flex justify-center pb-2">
              <RefreshFeedbackPill
                feedback={refreshFeedback}
                onDismiss={onDismissRefreshFeedback}
                onRetry={onRetryRefresh}
              />
            </div>
          )
        }
      >
        {sessionNavigationSlot}
        {genericChatError && (
          <div className="mb-2">
            <Notice
              tone={genericChatError.tone ?? "error"}
              onDismiss={onDismissChatError}
              actions={genericChatError.actions}
            >
              {genericChatError.message}
            </Notice>
          </div>
        )}
        {queuedDrawerSlot}
        <AcpConnectSlot />
        <QuestionPromptSlot
          onViewConversation={showingDocument ? onViewConversation : undefined}
        />
        {channelFooterSlot}
        <StagedQuotesStrip />
        {composerSlot}
        {trailingStarters}
      </ChatColumn>
    </div>
  );

  const dragOverlay = isAttachmentDragOver && (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[10px] border-2 border-dashed border-[var(--ring)] bg-[var(--surface-lift)]/80 backdrop-blur-sm"
    >
      <div className="flex flex-col items-center gap-2 text-[var(--content-default)]">
        <Paperclip className="h-6 w-6" />
        <span className="text-body-medium-default">
          {t("chatBody.dropFiles")}
        </span>
      </div>
    </div>
  );

  return (
    <div
      data-slot="chat-body"
      tabIndex={-1}
      className={outerClass}
      style={bottomInset ? { paddingBottom: bottomInset } : undefined}
      onDragEnter={dragHandlers.onDragEnter}
      onDragOver={dragHandlers.onDragOver}
      onDragLeave={dragHandlers.onDragLeave}
      onDrop={dragHandlers.onDrop}
    >
      <div className={innerClass}>
        <div className={groupClass}>
          <div
            key="transcript"
            hidden={showingDocument}
            inert={showingDocument || undefined}
            className={
              showingDocument
                ? "hidden"
                : isEmptyState
                  ? "contents"
                  : "flex min-h-0 flex-1 flex-col"
            }
          >
            <ChatScrollArea {...scrollAreaProps} />
          </div>
          {documentSlot != null && (
            <div
              key="document"
              data-slot="document-content"
              hidden={!showingDocument}
              inert={!showingDocument || undefined}
              className={
                showingDocument
                  ? "flex min-h-0 flex-1 flex-col overflow-hidden"
                  : "hidden"
              }
            >
              {documentSlot}
            </div>
          )}

          {!showingDocument && !isEmptyState && activeProcessOverlaysSlot && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center gap-2 px-3 pt-2">
              {/* Registry-driven row of active background-process overlays. The
                  caller owns which kinds it covers and their order; each overlay
                  self-gates on its own active ids. */}
              {activeProcessOverlaysSlot}
            </div>
          )}

          {renderComposerStack(showingDocument ? null : startersSlot)}
        </div>
      </div>
      {dragOverlay}
    </div>
  );
}
