import { DetailCard } from "@/components/detail-card";
import type { Watcher } from "@/domains/schedules/hooks/use-watchers";
import {
  watcherInterval,
  watcherProviderName,
  watcherTime,
} from "@/domains/schedules/watcher-labels";
import { useTranslation } from "@/i18n";
import { Tag } from "@mycadet/design-library/components/tag";

import { ScheduleRowShell } from "./schedule-row";

interface WatchersSectionProps {
  watchers: Watcher[];
  selectedWatcherId: string | null;
  onSelect: (id: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
}

/** The assistant's watchers, shown below the schedules. */
export function WatchersSection({
  watchers,
  selectedWatcherId,
  onSelect,
  onToggle,
}: WatchersSectionProps) {
  const { t } = useTranslation("schedules");
  return (
    <DetailCard>
      <h2 className="text-body-medium-default text-[var(--content-secondary)]">
        {t("watchers.title")}
      </h2>
      <p className="mt-1 text-body-small-default text-[var(--content-tertiary)]">
        {t("watchers.subtitle")}
      </p>
      <div className="mt-3">
        {watchers.map((watcher) => (
          <ScheduleRowShell
            key={watcher.id}
            name={watcher.name}
            badge={
              watcher.lastError ? (
                <Tag tone="negative">{t("watchers.problem")}</Tag>
              ) : undefined
            }
            metaParts={[
              watcherProviderName(watcher.providerId),
              watcherInterval(watcher.pollIntervalMs),
              watcher.lastPollAt
                ? t("watchers.checkedAt", {
                    time: watcherTime(watcher.lastPollAt),
                  })
                : t("watchers.notCheckedYet"),
            ]}
            enabled={watcher.enabled}
            selected={watcher.id === selectedWatcherId}
            onClick={() => onSelect(watcher.id)}
            onToggle={(enabled) => onToggle(watcher.id, enabled)}
            toggleAriaLabel={t("scheduleRow.toggleAria", {
              name: watcher.name,
            })}
          />
        ))}
      </div>
    </DetailCard>
  );
}
