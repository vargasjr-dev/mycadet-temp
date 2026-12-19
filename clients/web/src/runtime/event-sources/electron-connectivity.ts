import { publish, subscribe } from "@/lib/event-bus";
import {
  reportDeviceOnline,
  subscribeToConnectivity,
} from "@/runtime/connectivity";

export function publishElectronConnectivitySource(): () => void {
  // Seed main with the current device online state so it doesn't
  // assume online when the app launched while the device was offline.
  reportDeviceOnline(navigator.onLine);

  const unsubConnectivity = subscribeToConnectivity((state) => {
    publish("connectivity.state", { state });
  });

  const unsubOnline = subscribe("app.online", () => reportDeviceOnline(true));
  const unsubOffline = subscribe("app.offline", () =>
    reportDeviceOnline(false),
  );

  return () => {
    unsubConnectivity();
    unsubOnline();
    unsubOffline();
  };
}
