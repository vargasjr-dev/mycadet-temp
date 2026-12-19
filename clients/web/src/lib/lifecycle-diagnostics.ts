import { recordLifecycleDiagnostic } from "@/lib/diagnostics";
import { subscribe, type BusEventName } from "@/lib/event-bus";

const LIFECYCLE_EVENTS = [
  "app.resume",
  "app.hidden",
  "app.attention",
  "app.online",
  "app.offline",
  "power.suspend",
  "power.resume",
  "power.lock",
  "power.unlock",
  "power.active",
] as const satisfies readonly BusEventName[];

/**
 * Subscribe the lifecycle recorder to the bus. Returns an unsubscribe
 * that detaches every handler.
 */
export function subscribeLifecycleDiagnostics(): () => void {
  const unsubscribers = LIFECYCLE_EVENTS.map((event) =>
    subscribe(event, (payload) => {
      recordLifecycleDiagnostic(event, { ...payload });
    }),
  );
  return () => {
    for (const unsub of unsubscribers) {
      unsub();
    }
  };
}
