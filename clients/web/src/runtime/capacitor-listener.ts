import { captureError } from "@/lib/error-reporting/capture-error";
import type { PluginListenerHandle } from "@capacitor/core";

import { isNativePlatform } from "@/runtime/native-platform";

export function subscribeCapacitorListener(
  errorContext: string,
  subscribe: () => Promise<PluginListenerHandle>,
): () => void {
  if (!isNativePlatform()) {
    return () => undefined;
  }

  let handle: PluginListenerHandle | null = null;
  let cancelled = false;

  subscribe()
    .then((registered) => {
      if (cancelled) {
        void registered.remove();
        return;
      }
      handle = registered;
    })
    .catch((err) => {
      captureError(err, { context: errorContext, level: "warning" });
    });

  return () => {
    cancelled = true;
    void handle?.remove();
  };
}
