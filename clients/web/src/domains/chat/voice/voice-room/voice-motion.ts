/**
 * Room entry spring (see `voice-room.tsx`): the avatar rises from a smaller,
 * lower offset to center with a slight overshoot. Fires once when the room
 * opens; per-state expression is the avatar's own CSS loop, not a spring.
 */
export const AVATAR_ENTER_SPRING = {
  type: "spring" as const,
  stiffness: 200,
  damping: 18,
};

export function createAmplitudeSmoother({
  attackMs,
  releaseMs,
}: {
  attackMs: number;
  releaseMs: number;
}): { step: (target: number, dtMs: number) => number } {
  let value = 0;
  return {
    step(target: number, dtMs: number): number {
      const tau = target > value ? attackMs : releaseMs;
      const k = 1 - Math.exp(-Math.max(0, dtMs) / tau);
      value += (target - value) * k;
      return value;
    },
  };
}
