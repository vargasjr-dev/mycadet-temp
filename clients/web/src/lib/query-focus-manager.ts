import { focusManager } from "@tanstack/react-query";

import { subscribe } from "@/lib/event-bus";

/**
 * Configure TQ's global FocusManager to consume the event bus's
 * `app.resume` / `app.hidden` signals instead of raw DOM events.
 *
 * Call once at app init (inside the signal-source wiring effect in
 * `use-event-bus-init.ts`). Returns an unsubscribe function that
 * restores TQ's default listener.
 */
export function setupQueryFocusManager(): () => void {
  focusManager.setEventListener((handleFocus) => {
    const unsubResume = subscribe("app.resume", ({ signal }) => {
      if (signal === "online") {
        return;
      }
      handleFocus(true);
    });
    const unsubHidden = subscribe("app.hidden", () => {
      handleFocus(false);
    });
    return () => {
      unsubResume();
      unsubHidden();
    };
  });

  // Restore TQ's default listener on teardown by passing a no-op
  // setup that re-registers the standard visibilitychange handler.
  return () => {
    focusManager.setEventListener((handleFocus) => {
      const handler = () => handleFocus(document.visibilityState === "visible");
      document.addEventListener("visibilitychange", handler);
      return () => document.removeEventListener("visibilitychange", handler);
    });
  };
}
