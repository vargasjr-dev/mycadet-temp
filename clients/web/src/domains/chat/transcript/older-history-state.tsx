import { useTranslation } from "@/i18n";

/**
 * The older-history state row rendered at the very top of the transcript —
 * the feedback surface for the scroll-up pagination, so a scroll up that
 * fetches, fails, or has nothing left to fetch is legible instead of
 * looking stuck:
 *
 * - loading: a small spinner + "Loading earlier messages…" while the
 *   older page is in flight.
 * - failed: the last older-page fetch errored (loaded messages stay
 *   mounted) — "Couldn't load earlier messages." with a Retry action.
 * - exhausted: `hasMore` is false — a quiet "Beginning of conversation"
 *   marker, so an empty-feeling scroll up reads as "done", not "stuck".
 *
 * Subtle by design: a one-line, muted, centered row that scrolls away
 * with the content. The caller renders it only for conversations that
 * have messages.
 */
export interface OlderHistoryStateProps {
  /** An older page is being fetched right now. */
  isLoadingOlder: boolean;
  /** The most recent older-page fetch failed; the loaded history is
   *  still on screen and `onRetry` re-issues the fetch. */
  loadOlderFailed: boolean;
  /** Whether more older pages exist. `false` renders the
   *  beginning-of-conversation marker. */
  hasMore: boolean;
  /** Re-issues the older-page fetch after a failure. */
  onRetry: () => void;
}

export function OlderHistoryState({
  isLoadingOlder,
  loadOlderFailed,
  hasMore,
  onRetry,
}: OlderHistoryStateProps) {
  const { t } = useTranslation("chat");

  if (isLoadingOlder) {
    return (
      <div
        data-testid="older-history-loading"
        role="status"
        className="flex items-center justify-center gap-2 py-3 text-xs text-[var(--content-secondary)]"
      >
        <span
          aria-hidden="true"
          className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--border-base)] border-t-transparent"
        />
        {t("transcript.loadingEarlier")}
      </div>
    );
  }

  if (loadOlderFailed) {
    return (
      <div
        data-testid="older-history-failed"
        role="status"
        className="flex items-center justify-center gap-2 py-3 text-xs text-[var(--content-secondary)]"
      >
        <span>{t("transcript.loadEarlierFailed")}</span>
        <button
          type="button"
          data-testid="older-history-retry"
          onClick={onRetry}
          className="text-[var(--content-emphasised)] underline underline-offset-2"
        >
          {t("transcript.retry")}
        </button>
      </div>
    );
  }

  if (!hasMore) {
    return (
      <div
        data-testid="older-history-exhausted"
        aria-hidden="true"
        className="flex items-center justify-center py-3 text-xs text-[var(--content-secondary)]"
      >
        {t("transcript.startOfConversation")}
      </div>
    );
  }

  return null;
}
