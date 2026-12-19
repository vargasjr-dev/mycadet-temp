import { useCallback, useRef, useState } from "react";
import type { TouchEvent as ReactTouchEvent } from "react";

import { usePointerCoarse } from "@/utils/pointer";

/**
 * Minimum travel (px) on the primary axis to commit a swipe. Below this the drag
 * springs back and no callback fires.
 */
const DEFAULT_COMMIT_THRESHOLD_PX = 80;

/** Travel (px) on either axis before we decide the gesture's direction. */
const DEFAULT_DIRECTION_DEADZONE_PX = 8;

const DEFAULT_ESCAPE_RATIO = 0.8;

/**
 * Damping applied to drag distance once it passes the commit threshold, so the
 * content resists further travel and signals "release to commit" rather than
 * sliding away indefinitely.
 */
const DEFAULT_OVERDRAG_DAMPING = 0.35;

type GestureAxis = "undecided" | "primary" | "escape";

interface SwipeEngineOptions {
  /** Whether the gesture is armed (e.g. overlay is mounted / drawer is open). */
  enabled: boolean;
  /** The axis this gesture tracks as its primary swipe direction. */
  axis: "horizontal" | "vertical";
  /** Minimum travel (px) on the primary axis to commit. Defaults to 80. */
  commitThresholdPx?: number;
  /** Travel (px) on either axis before deciding direction. Defaults to 8. */
  deadzonePx?: number;
  /**
   * Escape-axis travel divided by primary-axis travel, above which we bail.
   * Defaults to 0.8.
   */
  escapeRatio?: number;
  /** Damping applied to drag beyond the commit threshold. Defaults to 0.35. */
  overdragDamping?: number;
  touchOnly?: boolean;
  /**
   * Fired on release when the primary-axis travel passes the commit threshold.
   * Receives the signed final delta on the primary axis (positive = right/down,
   * negative = left/up). Use the sign to dispatch direction-specific callbacks.
   */
  onCommit?: (delta: number) => void;
  /**
   * Fired during a live drag with the damped offset (signed, primary axis). The
   * engine also exposes the same value via `dragOffset` state for rendering.
   */
  onMove?: (offset: number) => void;
  onReset?: () => void;
}

interface SwipeEngineResult {
  /** Live drag offset (px) on the primary axis, signed. 0 at rest. */
  dragOffset: number;
  /** True while a drag is in progress on the primary axis (disable transitions). */
  isDragging: boolean;
  onTouchStart: (e: ReactTouchEvent) => void;
  onTouchMove: (e: ReactTouchEvent) => void;
  onTouchEnd: (e: ReactTouchEvent) => void;
  onTouchCancel: () => void;
}

/**
 * Generic single-touch swipe state machine shared by the axis-specific swipe
 * hooks. Tracks one touch, disambiguates the gesture's axis against a deadzone
 * and escape ratio, follows the finger with a damped `dragOffset`, and on
 * release commits if travel passed the threshold else springs back. Multi-touch
 * and escape-axis-dominant gestures are abandoned so the browser's own scrolling
 * is never hijacked.
 *
 * The axis-specific hooks ({@link use-swipe-horizontal}, `use-swipe-vertical`)
 * thin-wrap this engine, mapping the signed commit delta to direction callbacks
 * (left/right, down/up) and supplying haptics. `use-gallery-swipe` keeps its own
 * copy of the state machine and is not yet routed through this engine.
 */
export function useSwipeEngine({
  enabled,
  axis,
  commitThresholdPx = DEFAULT_COMMIT_THRESHOLD_PX,
  deadzonePx = DEFAULT_DIRECTION_DEADZONE_PX,
  escapeRatio = DEFAULT_ESCAPE_RATIO,
  overdragDamping = DEFAULT_OVERDRAG_DAMPING,
  touchOnly = true,
  onCommit,
  onMove,
  onReset,
}: SwipeEngineOptions): SwipeEngineResult {
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  // Subscribed, not sampled once. The pointer type does change on a
  // convertible folding into tablet mode, and a gesture armed on the reading
  // taken at mount stays inert (or stays armed) until whatever it lives on
  // remounts. Callers gate rendered affordances on the same signal, so the
  // affordance and the gesture it advertises agree.
  const isTouch = usePointerCoarse();

  // Mutable per-gesture state kept in a ref so touchmove/touchend read fresh
  // values without re-subscribing or re-rendering on every move. `touchId`
  // pins the gesture to the finger that started it, so a second finger can't
  // hijack or resume it.
  const gesture = useRef<{
    touchId: number;
    startX: number;
    startY: number;
    resolved: GestureAxis;
    lastDelta: number;
    // Latest raw delta (px) on the escape axis, tracked so the commit decision
    // can re-apply the same escape-ratio guard used during touchmove when the
    // released touch isn't in `changedTouches` (see onTouchEnd).
    lastEscape: number;
  } | null>(null);

  const reset = useCallback(() => {
    gesture.current = null;
    setDragOffset(0);
    setIsDragging(false);
    onReset?.();
  }, [onReset]);

  const onTouchStart = useCallback(
    (e: ReactTouchEvent) => {
      if (!enabled || (touchOnly && !isTouch)) {
        return;
      }
      if (e.touches.length !== 1) {
        reset();
        return;
      }
      const t = e.touches[0]!;
      gesture.current = {
        touchId: t.identifier,
        startX: t.clientX,
        startY: t.clientY,
        resolved: "undecided",
        lastDelta: 0,
        lastEscape: 0,
      };
    },
    [enabled, touchOnly, isTouch, reset],
  );

  const onTouchMove = useCallback(
    (e: ReactTouchEvent) => {
      const g = gesture.current;
      if (!g) {
        return;
      }
      if (e.touches.length !== 1) {
        reset();
        return;
      }
      const t = e.touches[0]!;
      // Ignore moves from a different finger than the one that armed the gesture.
      if (t.identifier !== g.touchId) {
        return;
      }
      const dx = t.clientX - g.startX;
      const dy = t.clientY - g.startY;
      const primary = axis === "horizontal" ? dx : dy;
      const escape = axis === "horizontal" ? dy : dx;
      g.lastDelta = primary;
      g.lastEscape = escape;

      if (g.resolved === "undecided") {
        if (Math.abs(primary) < deadzonePx && Math.abs(escape) < deadzonePx) {
          return;
        }
        // Escape-axis-dominant → let the gesture be a scroll/pan; stop tracking.
        if (Math.abs(escape) > Math.abs(primary) * escapeRatio) {
          gesture.current = null;
          return;
        }
        g.resolved = "primary";
        setIsDragging(true);
      }

      if (g.resolved !== "primary") {
        return;
      }

      // Re-check escape after arming: a gesture locked to the primary axis at
      // the deadzone can later turn mostly escape-axis (e.g. scrolling list
      // content). Abandon it so incidental primary-axis drift doesn't trigger
      // during a scroll. Once past the commit threshold the swipe is already
      // decided, so stop re-checking.
      if (
        Math.abs(primary) < commitThresholdPx &&
        Math.abs(escape) > Math.abs(primary) * escapeRatio
      ) {
        reset();
        return;
      }

      // Follow the finger, damping travel beyond the commit threshold.
      const sign = Math.sign(primary);
      const abs = Math.abs(primary);
      const damped =
        abs <= commitThresholdPx
          ? abs
          : commitThresholdPx + (abs - commitThresholdPx) * overdragDamping;
      const offset = sign * damped;
      setDragOffset(offset);
      onMove?.(offset);
    },
    [
      axis,
      deadzonePx,
      escapeRatio,
      commitThresholdPx,
      overdragDamping,
      onMove,
      reset,
    ],
  );

  const onTouchEnd = useCallback(
    (e: ReactTouchEvent) => {
      const g = gesture.current;
      if (!g || g.resolved !== "primary") {
        reset();
        return;
      }
      if (e.touches.length > 0) {
        reset();
        return;
      }
      // Decide from the true final delta, not the rendered `dragOffset`: prefer
      // the released touch's position (a fast flick's final move can land only
      // on `changedTouches`), and fall back to the last deltas seen in
      // touchmove.
      const released = Array.from(e.changedTouches).find(
        (t) => t.identifier === g.touchId,
      );
      const finalDx = released ? released.clientX - g.startX : null;
      const finalDy = released ? released.clientY - g.startY : null;
      const finalPrimary =
        finalDx !== null && finalDy !== null
          ? axis === "horizontal"
            ? finalDx
            : finalDy
          : g.lastDelta;
      const finalEscape =
        finalDx !== null && finalDy !== null
          ? axis === "horizontal"
            ? finalDy
            : finalDx
          : g.lastEscape;
      const escapeDominant =
        Math.abs(finalEscape) > Math.abs(finalPrimary) * escapeRatio;
      if (!escapeDominant && Math.abs(finalPrimary) >= commitThresholdPx) {
        onCommit?.(finalPrimary);
      }
      reset();
    },
    [axis, commitThresholdPx, escapeRatio, onCommit, reset],
  );

  return {
    dragOffset,
    isDragging,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel: reset,
  };
}
