/** "$50" for whole-dollar amounts; "$50.50" only when cents are present. */
export function formatDollars(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

/** "$50/mo" for whole-dollar amounts; "$50.50/mo" only when cents are present. */
export function formatMonthly(cents: number): string {
  return `${formatDollars(cents)}/mo`;
}

/**
 * Signed monthly delta, e.g. `+$25/mo` or `−$25/mo`. Uses the U+2212 minus
 * sign (not an ASCII hyphen) so a negative delta typesets cleanly.
 */
export function formatDelta(deltaCents: number): string {
  const prefix = deltaCents > 0 ? "+" : "−";
  return `${prefix}${formatDollars(Math.abs(deltaCents))}/mo`;
}

/** "30 GB storage" */
export function storageRowLabel(storageGib: number): string {
  return `${storageGib} GB storage`;
}

export function creditRowLabel(creditsUsd: number): string {
  return `${formatDollars(creditsUsd * 100)} of bundled credits`;
}
