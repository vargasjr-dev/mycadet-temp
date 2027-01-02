import { afterEach, beforeEach } from "bun:test";

/** Accelerate only the tests in this scope. Leave module and suite setup on real timers. */
export function useFastTimers(onSchedule?: (delay: number) => void): void {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFastTimers(onSchedule);
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
  });
}

/**
 * Run timer callbacks once, in scheduling order, on the next microtask.
 * Use this directly only for a portion of a test and restore in finally.
 * Use Bun's fake timers when cancellation or elapsed time matters.
 */
export function installFastTimers(
  onSchedule?: (delay: number) => void,
): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;

  // The microtask has no native timer to cancel. Return an inert handle for
  // code that clears the timer or calls methods such as unref().
  const handle = realSetTimeout(() => {}, 0);
  clearTimeout(handle);
  const runOnNextMicrotask = (
    _target: typeof realSetTimeout | typeof realSetInterval,
    _receiver: unknown,
    [handler, delay, ...args]: Parameters<typeof realSetTimeout>,
  ) => {
    onSchedule?.(delay ?? 0);
    if (typeof handler === "function") {
      void Promise.resolve().then(() => handler(...args));
    }
    return handle;
  };

  globalThis.setTimeout = new Proxy<typeof realSetTimeout>(realSetTimeout, {
    apply: runOnNextMicrotask,
  });
  // An accelerated interval fires once. Tests that need true repetition
  // should use the native clock.
  globalThis.setInterval = new Proxy<typeof realSetInterval>(realSetInterval, {
    apply: runOnNextMicrotask,
  });

  return () => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.setInterval = realSetInterval;
  };
}
