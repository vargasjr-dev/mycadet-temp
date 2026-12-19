import { useEffect, useRef } from "react";

import { createAmplitudeSmoother } from "./voice-motion";

export type VoiceEyeReaction = "listening" | "responding" | null;

/**
 * Attack/release per gesture. Listening tracks the mic tightly so the eyes
 * answer the speaker's onset; responding is softer at both ends so the eyes
 * ride the shape of a phrase rather than every plosive in it.
 */
const BALLISTICS: Record<
  NonNullable<VoiceEyeReaction>,
  { attackMs: number; releaseMs: number }
> = {
  listening: { attackMs: 70, releaseMs: 300 },
  responding: { attackMs: 110, releaseMs: 380 },
};

/**
 * Drive `--eye-amp` (0–1) on the returned element from a live amplitude poll.
 *
 * The element also carries `data-eye-reaction`, which selects the gesture in
 * CSS (see `.voice-room-eyes-reactive` in `index.css`). Returns a ref to spread
 * onto the wrapper that should carry the motion.
 */
export function useReactiveEyes(
  reaction: VoiceEyeReaction,
  getAmplitude?: () => number,
) {
  const ref = useRef<HTMLDivElement | null>(null);
  const getAmplitudeRef = useRef(getAmplitude);
  useEffect(() => {
    getAmplitudeRef.current = getAmplitude;
  }, [getAmplitude]);

  useEffect(() => {
    const node = ref.current;
    if (!node) {
      return;
    }
    // No gesture, no source, or the user asked for less motion: park the var
    // at rest so the wrapper is a no-op transform rather than a stale pose.
    if (
      !reaction ||
      !getAmplitudeRef.current ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      node.style.setProperty("--eye-amp", "0");
      return;
    }

    const smoother = createAmplitudeSmoother(BALLISTICS[reaction]);
    let raf = 0;
    let lastTime = performance.now();
    let lastWritten = "";
    const tick = (now: number) => {
      const dt = Math.min(100, now - lastTime);
      lastTime = now;
      const source = getAmplitudeRef.current;
      const target = source ? Math.min(1, Math.max(0, source())) : 0;
      const next = smoother.step(target, dt).toFixed(3);
      if (next !== lastWritten) {
        lastWritten = next;
        node.style.setProperty("--eye-amp", next);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      // Release the pose on unmount/gesture change so the next state does not
      // inherit a frozen mid-syllable value.
      node.style.setProperty("--eye-amp", "0");
    };
  }, [reaction]);

  return ref;
}
