import { type ForwardedRef } from "react";

import {
  Transcript,
  type TranscriptHandle,
  type TranscriptProps,
} from "@/domains/chat/transcript/transcript";
import { ChatEmptyState } from "@/domains/chat/components/chat-empty-state";
import type { ChatEmptyStateProps } from "@/domains/chat/components/chat-empty-state";
import { ChatSkeleton } from "@/domains/chat/components/chat-skeleton";

export interface ChatScrollAreaProps {
  /** True while the first page of history is loading. */
  isLoadingHistory: boolean;
  /** Number of merged display messages currently visible. */
  messageCount: number;
  /**
   * Whether to render the {@link ChatEmptyState} hero. The caller derives
   * this from its own composite state (typically
   * `!isLoadingHistory && messageCount === 0`) so the empty-state
   * branch's exact precondition stays in the parent.
   */
  showEmptyState: boolean;
  /** {@link ChatEmptyStateProps} forwarded to {@link ChatEmptyState}. */
  emptyStateProps: ChatEmptyStateProps;
  /** Ref forwarded to the underlying {@link Transcript}. */
  transcriptRef: ForwardedRef<TranscriptHandle>;
  /** {@link TranscriptProps} forwarded to {@link Transcript}. */
  transcriptProps: TranscriptProps;
}

export function ChatScrollArea({
  isLoadingHistory,
  messageCount,
  showEmptyState,
  emptyStateProps,
  transcriptRef,
  transcriptProps,
}: ChatScrollAreaProps) {
  // When the empty state is shown, this wrapper must NOT take `flex-1` so
  // the parent `ChatBody` can center it together with the composer +
  // starters as a single group. In all other states (skeleton,
  // transcript), `flex-1` lets the content fill the available height, which
  // is also how bottom UI that needs space gets it: the nudge banner is a
  // flow sibling in `ChatBody`, so nothing here has to reserve room for it.
  // Only genuinely floating UI (the scroll-to-latest pill) overlays this
  // area, and that reserves nothing by design.
  const wrapperClass = showEmptyState
    ? "relative flex min-h-0 flex-col"
    : "relative flex min-h-0 flex-1 flex-col";

  return (
    <div className={wrapperClass}>
      {isLoadingHistory && messageCount === 0 && <ChatSkeleton />}
      {showEmptyState && <ChatEmptyState {...emptyStateProps} />}
      {messageCount > 0 && (
        <Transcript ref={transcriptRef} {...transcriptProps} />
      )}
    </div>
  );
}
