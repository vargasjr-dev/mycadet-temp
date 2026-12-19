import { useCallback, useRef, type TouchEvent as ReactTouchEvent } from "react";

import { haptic } from "@/utils/haptics";
import { isInteractiveTarget } from "@/utils/interactive-target";
import { isPointerCoarse } from "@/utils/pointer";

/**
 * The app's long-press tuning: how long a press is held before it counts as a
 * hold, and how far the pointer may wander first.
 *
 * Exported because more than one gesture answers to them. The voice room's
 * shutter runs a press model of its own (it arms on pointers, so a mouse can
 * hold too, and it has a tap of its own to suppress) and cannot reuse this
 * hook, but two different answers to "how long is held" in one app is a hold
 * that feels wrong on whichever surface lost the coin toss.
 */
export const LONG_PRESS_THRESHOLD_MS = 500;
export const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

export interface UseLongPressHandlers {
  onTouchStart: (e: ReactTouchEvent) => void;
  onTouchMove: (e: ReactTouchEvent) => void;
  onTouchEnd: () => void;
  onTouchCancel: () => void;
}

export interface UseLongPressOptions {
  shouldSkip?: (target: Element | null) => boolean;
  ignoreInteractiveTarget?: boolean;
}

export function useLongPress(
  callback: () => void,
  threshold: number = LONG_PRESS_THRESHOLD_MS,
  options: UseLongPressOptions = {},
): UseLongPressHandlers {
  const { shouldSkip, ignoreInteractiveTarget = false } = options;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const onTouchStart = useCallback(
    (e: ReactTouchEvent) => {
      if (!isPointerCoarse()) {
        return;
      }
      const touch = e.touches[0];
      if (!touch) {
        return;
      }
      const target = e.target as Element | null;
      if (!ignoreInteractiveTarget && isInteractiveTarget(target)) {
        return;
      }
      if (shouldSkip?.(target)) {
        return;
      }
      startPosRef.current = { x: touch.clientX, y: touch.clientY };
      clearTimer();
      timerRef.current = setTimeout(() => {
        const selection = window.getSelection();
        if (selection && selection.toString().length > 0) {
          clearTimer();
          return;
        }
        haptic.light();
        callback();
      }, threshold);
    },
    [callback, threshold, clearTimer, shouldSkip, ignoreInteractiveTarget],
  );

  const onTouchMove = useCallback(
    (e: ReactTouchEvent) => {
      if (!startPosRef.current) {
        return;
      }
      const touch = e.touches[0];
      if (!touch) {
        return;
      }
      const dx = touch.clientX - startPosRef.current.x;
      const dy = touch.clientY - startPosRef.current.y;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_TOLERANCE_PX) {
        clearTimer();
      }
    },
    [clearTimer],
  );

  const onTouchEnd = useCallback(() => {
    clearTimer();
    startPosRef.current = null;
  }, [clearTimer]);

  const onTouchCancel = useCallback(() => {
    clearTimer();
    startPosRef.current = null;
  }, [clearTimer]);

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel };
}
