/**
 * The memory plugin's single channel for generic host utilities. Every module
 * in this plugin obtains these helpers here rather than importing the host
 * `util/*` modules directly, so the host imports below are the plugin's sole
 * util escapes (tracked by `plugin-import-boundary-guard.test.ts`), mirroring
 * `logging.ts` and `paths.ts`.
 *
 * Forwarding (not copying) is deliberate: `BackendUnavailableError` identity
 * must be shared with the host — `persistence/job-utils` classifies plugin-
 * thrown errors via `instanceof` — and `isAbortReason` must agree with the
 * host's abort-reason tagging. The pure helpers forward alongside them so the
 * plugin has exactly one file to re-home per concern (own the copy, or a
 * contract facet) if memory ever builds as an external plugin.
 *
 * Namespace imports keep this module loadable under tests that mock a host
 * util with a subset of its exports; each wrapper resolves its function at
 * call time, so `mock.module` interception keeps working through the waist.
 */
import type { AbortReason } from "../../../util/abort-reasons.js";
import { isAbortReason as hostIsAbortReason } from "../../../util/abort-reasons.js";
import { redactLogString as hostRedactLogString } from "../../../util/log-redact.js";
import { isProcessAlive as hostIsProcessAlive } from "../../../util/process-liveness.js";
import {
  abortableSleep as hostAbortableSleep,
  computeRetryDelay as hostComputeRetryDelay,
} from "../../../util/retry.js";
import type { SqliteRetryOptions } from "../../../util/sqlite-retry.js";
import { withSqliteRetry as hostWithSqliteRetry } from "../../../util/sqlite-retry.js";
import { stripCommentLines as hostStripCommentLinesFn } from "../../../util/strip-comment-lines.js";
import { truncate as hostTruncateFn } from "../../../util/truncate.js";
import { workerComputeEnv as hostWorkerComputeEnv } from "../../../util/worker-compute.js";
import { workerMemoryEnv as hostWorkerMemoryEnv } from "../../../util/worker-memory.js";

export function isAbortReason(value: unknown): value is AbortReason {
  return hostIsAbortReason(value);
}

export function redactLogString(value: string): string {
  return hostRedactLogString(value);
}

export function isProcessAlive(pid: number): boolean {
  return hostIsProcessAlive(pid);
}

export function computeRetryDelay(
  attempt: number,
  baseDelayMs?: number,
): number {
  return baseDelayMs === undefined
    ? hostComputeRetryDelay(attempt)
    : hostComputeRetryDelay(attempt, baseDelayMs);
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return hostAbortableSleep(ms, signal);
}

export function withSqliteRetry<T>(
  fn: () => T | Promise<T>,
  options: SqliteRetryOptions,
): Promise<T> {
  return hostWithSqliteRetry(fn, options);
}

export function stripCommentLines(content: string): string {
  return hostStripCommentLinesFn(content);
}

export function truncate(str: string, maxLen: number, suffix?: string): string {
  return suffix === undefined
    ? hostTruncateFn(str, maxLen)
    : hostTruncateFn(str, maxLen, suffix);
}

export function workerMemoryEnv(): Record<string, string | undefined> {
  return hostWorkerMemoryEnv();
}

export function workerComputeEnv(): Record<string, string> {
  return hostWorkerComputeEnv();
}
