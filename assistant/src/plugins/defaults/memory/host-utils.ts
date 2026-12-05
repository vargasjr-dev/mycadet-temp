/**
 * Argument-shaping helpers for the memory plugin's host utilities — the
 * optional-argument forms the host exports with defaulted parameters. The
 * plugin has exactly one file to re-home per concern if memory ever builds
 * as an external plugin.
 */
import { computeRetryDelay as hostComputeRetryDelay } from "../../../util/retry.js";
import { truncate as hostTruncateFn } from "../../../util/truncate.js";

export function computeRetryDelay(
  attempt: number,
  baseDelayMs?: number,
): number {
  return baseDelayMs === undefined
    ? hostComputeRetryDelay(attempt)
    : hostComputeRetryDelay(attempt, baseDelayMs);
}

export function truncate(str: string, maxLen: number, suffix?: string): string {
  return suffix === undefined
    ? hostTruncateFn(str, maxLen)
    : hostTruncateFn(str, maxLen, suffix);
}
