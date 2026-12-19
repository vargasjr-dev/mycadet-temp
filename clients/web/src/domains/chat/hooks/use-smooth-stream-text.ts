import { useEffect, useRef, useState } from "react";

import { useReducedMotion } from "motion/react";

import { recordUpdate } from "@/lib/commit-pressure";

const DRAIN_TIME_CONSTANT_MS = 220;
/** Floor so a trickling stream still reads as typing, not as stalled. */
const MIN_CHARS_PER_SECOND = 45;
/**
 * State commits are throttled below rAF rate: every commit re-renders the
 * streaming message's markdown, and ~30fps is indistinguishable from 60fps
 * for a character reveal at these speeds.
 */
const COMMIT_INTERVAL_MS = 1000 / 30;

export function useSmoothStreamText(target: string | null): string | null {
  const reducedMotion = useReducedMotion();
  const [revealedLength, setRevealedLength] = useState(0);
  // Fractional progress lives in refs so the rAF loop can advance every frame
  // while state commits stay throttled to COMMIT_INTERVAL_MS.
  const targetRef = useRef("");
  const revealedRef = useRef(0);
  const hasTarget = target !== null && !reducedMotion;

  useEffect(() => {
    targetRef.current = target ?? "";
  }, [target]);

  useEffect(() => {
    if (!hasTarget) {
      return;
    }

    // Entering a stream: show what already exists, smooth only new growth.
    revealedRef.current = targetRef.current.length;
    setRevealedLength(targetRef.current.length);

    let raf = 0;
    let last = performance.now();
    let lastCommit = 0;
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      const targetLength = targetRef.current.length;
      let revealed = Math.min(revealedRef.current, targetLength);
      if (revealed < targetLength) {
        const backlog = targetLength - revealed;
        const step = Math.max(
          backlog * (1 - Math.exp(-dt / DRAIN_TIME_CONSTANT_MS)),
          (MIN_CHARS_PER_SECOND * dt) / 1000,
        );
        revealed = Math.min(targetLength, revealed + step);
      }
      if (revealed !== revealedRef.current) {
        revealedRef.current = revealed;
        if (
          now - lastCommit >= COMMIT_INTERVAL_MS ||
          revealed >= targetLength
        ) {
          lastCommit = now;
          recordUpdate("smooth-stream");
          setRevealedLength(Math.floor(revealed));
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [hasTarget]);

  if (target === null) {
    return null;
  }
  if (reducedMotion) {
    return target;
  }
  const raw = Math.min(target.length, Math.max(0, Math.floor(revealedLength)));
  // Returning the target itself (not a same-length slice) when caught up lets
  // callers detect the caught-up state by identity.
  if (raw >= target.length) {
    return target;
  }
  return target.slice(0, raw);
}
