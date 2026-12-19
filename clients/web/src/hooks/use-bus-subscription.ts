import { useEffect, useLayoutEffect, useRef } from "react";

import { subscribe, type BusEventName, type BusHandler } from "@/lib/event-bus";

export function useBusSubscription<K extends BusEventName>(
  event: K,
  handler: BusHandler<K>,
): void {
  // Update the latest-handler ref in a commit-phase effect so the
  // subscription callback only ever sees handlers from committed
  // renders. Mutating the ref during render would let an event
  // delivered in the render→commit window (or after an aborted
  // render under concurrent React) invoke a handler whose closures
  // do not match the rendered UI state.
  const handlerRef = useRef(handler);
  useLayoutEffect(() => {
    handlerRef.current = handler;
  });

  useEffect(() => {
    return subscribe(event, (payload) => {
      handlerRef.current(payload);
    });
  }, [event]);
}
