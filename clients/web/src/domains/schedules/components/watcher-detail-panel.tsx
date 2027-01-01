import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { DetailShellHeader } from "@/components/detail-shell";
import { InsetDetailCard } from "@/components/inset-detail-card";
import {
  type useWatchers,
  type Watcher,
  type WatcherEvent,
  watcherEventsQueryOptions,
} from "@/domains/schedules/hooks/use-watchers";
import {
  watcherInterval,
  watcherProviderName,
  watcherTime,
} from "@/domains/schedules/watcher-labels";
import { useTranslation } from "@/i18n";
import { Button } from "@mycadet/design-library";
import { Input, Textarea } from "@mycadet/design-library/components/input";
import { Notice } from "@mycadet/design-library/components/notice";
import { Skeleton } from "@mycadet/design-library/components/skeleton";
import { Tag } from "@mycadet/design-library/components/tag";
import { Toggle } from "@mycadet/design-library/components/toggle";

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center justify-between gap-4">
      <span className="shrink-0 text-[var(--content-secondary)]">{label}</span>
      <span className="flex min-w-0 items-center justify-end gap-2 truncate text-right text-[var(--content-default)]">
        {value}
      </span>
    </div>
  );
}

function EventOutcome({ event }: { event: WatcherEvent }) {
  const { t } = useTranslation("schedules");
  if (event.disposition === "error") {
    return <Tag tone="negative">{t("watchers.eventFailed")}</Tag>;
  }
  if (event.disposition !== "pending") {
    return <Tag tone="positive">{t("watchers.eventProcessed")}</Tag>;
  }
  return event.attempts > 0 ? (
    <Tag tone="warning">{t("watchers.eventRetrying")}</Tag>
  ) : (
    <Tag tone="neutral">{t("watchers.eventWaiting")}</Tag>
  );
}

function EventRow({ event }: { event: WatcherEvent }) {
  const { t } = useTranslation("schedules");
  const retrying = event.disposition === "pending" && event.attempts > 0;
  const failed = event.disposition === "error";
  return (
    <li className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 [&+&]:border-t [&+&]:border-[var(--border-base)]">
      <div className="flex items-start justify-between gap-3">
        <span className="line-clamp-2 min-w-0 pb-0.5 break-words text-body-medium-lighter text-[var(--content-default)]">
          {event.summary}
        </span>
        <EventOutcome event={event} />
      </div>
      <span className="text-body-small-default text-[var(--content-tertiary)]">
        {watcherTime(event.createdAt)}
      </span>
      {(failed || retrying) && event.llmAction ? (
        <span className="line-clamp-3 pb-0.5 break-words text-body-small-default text-[var(--content-secondary)]">
          {event.llmAction}
        </span>
      ) : null}
      {retrying && event.retryAt ? (
        <span className="text-body-small-default text-[var(--content-secondary)]">
          {t("watchers.retryAt", { time: watcherTime(event.retryAt) })}
        </span>
      ) : null}
    </li>
  );
}

function RecentEvents({
  assistantId,
  watcherId,
}: {
  assistantId: string;
  watcherId: string;
}) {
  const { t } = useTranslation("schedules");
  const {
    data: events,
    isError,
    refetch,
  } = useQuery(watcherEventsQueryOptions(assistantId, watcherId));

  if (isError && !events) {
    return (
      <Notice
        tone="error"
        actions={
          <button
            type="button"
            onClick={() => void refetch()}
            className="cursor-pointer underline hover:no-underline"
          >
            {t("schedulesPanel.retry")}
          </button>
        }
      >
        {t("watchers.eventsFailed")}
      </Notice>
    );
  }
  if (!events) {
    return <Skeleton className="h-12 rounded-md" />;
  }
  if (events.length === 0) {
    return (
      <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
        {t("watchers.noEvents")}
      </p>
    );
  }
  return (
    <ul>
      {events.map((event) => (
        <EventRow key={event.id} event={event} />
      ))}
    </ul>
  );
}

interface WatcherDetailPanelProps {
  assistantId: string;
  watcher: Watcher;
  update: ReturnType<typeof useWatchers>["update"];
  onClose: () => void;
}

/**
 * One watcher in the Schedules page's right pane. Mount it with the watcher's
 * id as `key`, so unsaved edits never carry over to another watcher.
 */
export function WatcherDetailPanel({
  assistantId,
  watcher,
  update,
  onClose,
}: WatcherDetailPanelProps) {
  const { t } = useTranslation("schedules");
  // Null until edited, so the fields follow the saved watcher.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [promptDraft, setPromptDraft] = useState<string | null>(null);
  const name = nameDraft ?? watcher.name;
  const prompt = promptDraft ?? watcher.actionPrompt;
  const isDirty = name !== watcher.name || prompt !== watcher.actionPrompt;
  const canSave = isDirty && name.trim() !== "" && prompt.trim() !== "";

  const discard = () => {
    setNameDraft(null);
    setPromptDraft(null);
  };
  const save = () =>
    update.mutate(
      {
        id: watcher.id,
        changes: { name: name.trim(), action_prompt: prompt.trim() },
      },
      { onSuccess: discard },
    );

  return (
    <div className="flex h-full flex-col bg-[var(--surface-overlay)] md:rounded-[var(--radius-xl)] md:border md:border-[var(--border-base)]">
      <DetailShellHeader
        title={watcher.name}
        closeLabel={t("watchers.closeAria")}
        closeTooltip={t("scheduleDetail.close")}
        onClose={onClose}
      />

      <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-5 py-5">
        {watcher.lastError ? (
          <Notice tone="error" title={t("watchers.lastCheckFailed")}>
            <span className="break-words">{watcher.lastError}</span>
          </Notice>
        ) : null}

        <InsetDetailCard title={t("scheduleDetail.details")}>
          <div className="space-y-2 text-body-medium-lighter">
            <InfoRow
              label={t("scheduleDetail.status")}
              value={
                <>
                  {watcher.enabled ? t("watchers.on") : t("watchers.paused")}
                  <Toggle
                    size="sm"
                    checked={watcher.enabled}
                    disabled={update.isPending}
                    onChange={(enabled) =>
                      update.mutate({ id: watcher.id, changes: { enabled } })
                    }
                    aria-label={t("scheduleDetail.toggleAria", {
                      name: watcher.name,
                    })}
                  />
                </>
              }
            />
            <InfoRow
              label={t("watchers.source")}
              value={watcherProviderName(watcher.providerId)}
            />
            <InfoRow
              label={t("watchers.checks")}
              value={watcherInterval(watcher.pollIntervalMs)}
            />
            <InfoRow
              label={t("watchers.lastCheck")}
              value={
                watcher.lastPollAt
                  ? watcherTime(watcher.lastPollAt)
                  : t("watchers.notCheckedYet")
              }
            />
            {watcher.enabled ? (
              <InfoRow
                label={t("watchers.nextCheck")}
                value={watcherTime(watcher.nextPollAt)}
              />
            ) : null}
          </div>
        </InsetDetailCard>

        <InsetDetailCard title={t("watchers.settings")}>
          <div className="flex flex-col gap-4">
            <Input
              label={t("watchers.name")}
              value={name}
              onChange={(event) => setNameDraft(event.target.value)}
              fullWidth
            />
            <Textarea
              label={t("watchers.instructions")}
              helperText={t("watchers.instructionsHelp")}
              value={prompt}
              rows={5}
              onChange={(event) => setPromptDraft(event.target.value)}
              fullWidth
            />
          </div>
        </InsetDetailCard>

        <InsetDetailCard title={t("watchers.recentEvents")}>
          <RecentEvents assistantId={assistantId} watcherId={watcher.id} />
        </InsetDetailCard>
      </div>

      {isDirty ? (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hover)] p-[var(--app-spacing-lg)]">
          <Button
            variant="outlined"
            onClick={discard}
            disabled={update.isPending}
          >
            {t("scheduleDetail.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={save}
            loading={update.isPending}
            disabled={!canSave || update.isPending}
          >
            {t("watchers.save")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
