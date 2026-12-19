/**
 * Format a `Date` as a "YYYY-MM-DD" string representing the calendar date in
 * the given IANA timezone. `en-CA` yields ISO-like `YYYY-MM-DD` output.
 */
export function toTimezoneDateString(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function timezoneDayStartEpoch(dateStr: string, tz: string): number {
  // Desired wall clock, scalarized by treating its Y-M-D-H-M-S as if UTC.
  const desired = Date.parse(dateStr + "T00:00:00Z");
  // First guess: interpret the desired wall clock as if it were UTC, then
  // correct by the offset between the wall clock `guess` actually shows in
  // `tz` and the desired one. A second pass converges DST-boundary days.
  let guess = desired;
  for (let pass = 0; pass < 2; pass++) {
    const observed = zonedWallClockEpoch(new Date(guess), tz);
    guess -= observed - desired;
  }

  if (toTimezoneDateString(new Date(guess), tz) < dateStr) {
    const offsetBefore = zonedWallClockEpoch(new Date(guess), tz) - guess;
    const afterGap = guess + 60 * 60 * 1000;
    const offsetAfter = zonedWallClockEpoch(new Date(afterGap), tz) - afterGap;
    // gapMs is positive (typically one hour); adding it skips the missing
    // local hour and lands on the first instant whose wall clock is `dateStr`.
    const gapMs = offsetAfter - offsetBefore;
    guess += gapMs;
  }
  return guess;
}

/**
 * Read the wall clock that `instant` shows in `tz` and scalarize it by
 * treating its Y-M-D-H-M-S as if UTC, returning that as epoch ms. Used to
 * compare an observed wall clock against a desired one.
 */
function zonedWallClockEpoch(instant: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
}
