import { act } from "@testing-library/react";

export interface RafTestHarness {
  /**
   * Fire every currently pending callback once with the given timestamp
   * (defaults to `performance.now()`).
   */
  fireFrame(timestamp?: number): void;
  /** `fireFrame` wrapped in `act()`, for callbacks that update React state. */
  pumpFrame(timestamp?: number): void;
  /** Callbacks scheduled but not yet fired or canceled. */
  pendingCallbacks(): FrameRequestCallback[];
  /** Total `requestAnimationFrame` calls since install. */
  requestCount(): number;
  /** Ids passed to `cancelAnimationFrame` since install. */
  canceledIds(): readonly number[];
  /** Reinstate the real `requestAnimationFrame` / `cancelAnimationFrame`. */
  restore(): void;
}

export function installRafTestHarness(): RafTestHarness {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  let requests = 0;
  const canceled: number[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    requests += 1;
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    canceled.push(id);
    callbacks.delete(id);
  };

  const fireFrame = (timestamp = performance.now()) => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const cb of pending) {
      cb(timestamp);
    }
  };

  return {
    fireFrame,
    pumpFrame(timestamp?: number) {
      act(() => {
        fireFrame(timestamp);
      });
    },
    pendingCallbacks: () => [...callbacks.values()],
    requestCount: () => requests,
    canceledIds: () => canceled,
    restore() {
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancelRaf;
    },
  };
}
