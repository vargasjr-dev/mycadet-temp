/**
 * Display formatters for the timeline inspector, matching the approved
 * mockups: sub-second durations in ms, seconds to one decimal, costs at
 * 2 decimals once they leave the millicent range, clock timestamps with
 * millisecond precision.
 */

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatTimelineCost(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) {
    return "—";
  }
  if (usd >= 1) {
    return `$${usd.toFixed(2)}`;
  }
  return `$${usd.toFixed(4)}`;
}

export function formatClockTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) {
    return "—";
  }
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const msPart = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${msPart}`;
}
