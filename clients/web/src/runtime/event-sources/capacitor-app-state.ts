import { subscribeCapacitorListener } from "@/runtime/capacitor-listener";
import { publishLifecycleEdge } from "@/runtime/event-sources/lifecycle-edge";

export function publishCapacitorAppStateSource(): () => void {
  return subscribeCapacitorListener("event_bus_capacitor_init", async () => {
    const { App } = await import("@capacitor/app");
    return App.addListener("appStateChange", ({ isActive }) => {
      if (isActive) {
        publishLifecycleEdge("resume", "app_state");
      } else {
        publishLifecycleEdge("hidden", "app_state");
      }
    });
  });
}
