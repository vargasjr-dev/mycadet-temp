import { formatLocale, t } from "@/i18n";

const PROVIDER_NAMES: Record<string, string> = {
  github: "GitHub",
  gmail: "Gmail",
  "google-calendar": "Google Calendar",
  linear: "Linear",
  "outlook-calendar": "Outlook Calendar",
  outlook: "Outlook",
};

export function watcherProviderName(providerId: string): string {
  return PROVIDER_NAMES[providerId] ?? providerId;
}

/** How often a watcher checks its source. Can be well under a minute. */
export function watcherInterval(ms: number): string {
  if (ms < 60_000) {
    return t("schedules:watchers.everySeconds", {
      count: Math.round(ms / 1000),
    });
  }
  const minutes = Math.round(ms / 60_000);
  return minutes % 60 === 0
    ? t("scheduleFormatters.everyHours", { count: minutes / 60 })
    : t("scheduleFormatters.everyMinutes", { count: minutes });
}

export function watcherTime(ts: number): string {
  return new Date(ts).toLocaleString(formatLocale(), {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
