import { EDGE_SWIPE_HIT_ZONE_PX } from "@/hooks/use-edge-swipe";

export interface EdgeSwipeHitZoneProps {
  /** Whether the edge-swipe gesture is active (typically mobile). */
  enabled: boolean;
}

export function EdgeSwipeHitZone({ enabled }: EdgeSwipeHitZoneProps) {
  if (!enabled) {
    return null;
  }
  return (
    <div
      aria-hidden
      className="absolute inset-y-0 left-0 z-10"
      style={{ width: EDGE_SWIPE_HIT_ZONE_PX }}
    />
  );
}
