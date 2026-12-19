import { publish } from "@/lib/event-bus";
import {
  advanceReconnectCursor,
  getReconnectCursor,
} from "@/lib/streaming/reconnect-cursor";

/**
 * Anchor the live SSE connection at the server seq `S` once per
 * cold session.
 *
 * Called when `/messages` resolves for the active conversation. When
 * `S` is a real position and the connection is still cold (cursor
 * `null`), this seeds the resumable cursor at `S` and requests a single
 * re-anchor reconnect so the daemon replays `seq > S` from its ring. A
 * no-op otherwise.
 */
export function anchorColdStartReplay(serverSeq: number | null): void {
  if (serverSeq === null) {
    return;
  }
  if (getReconnectCursor() !== null) {
    return;
  }

  // Seed the resumable cursor at the snapshot position. The cold connect
  // that is already in flight was opened cursor-less (before `S` was
  // known), so the bounce below is what actually carries `lastSeenSeq`;
  // seeding first means `buildEventsQuery` reads `S` on the reopen.
  advanceReconnectCursor(serverSeq);

  // Re-anchor the connection. `sse-service` tears down the cursor-less
  // connect and reopens carrying `lastSeenSeq = S`. If no connection is
  // attached yet (the rare case where `/messages` won the race), the
  // bounce is a no-op and the upcoming cold connect carries the seeded
  // cursor directly.
  publish("sse.anchor-requested", {});
}
