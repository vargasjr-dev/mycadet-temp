import { useEffect } from "react";

import { sseService } from "@/assistant/sse-service";
import { subscribeLifecycleDiagnostics } from "@/lib/lifecycle-diagnostics";
import { setupQueryFocusManager } from "@/lib/query-focus-manager";
import { publishCapacitorAppStateSource } from "@/runtime/event-sources/capacitor-app-state";
import { publishShareInboxSource } from "@/runtime/share-inbox";
import { publishVisibilitySource } from "@/runtime/event-sources/dom-visibility";
import { publishElectronConnectivitySource } from "@/runtime/event-sources/electron-connectivity";
import { publishElectronDeepLinksSource } from "@/runtime/event-sources/electron-deep-links";
import { publishElectronDownloadsSource } from "@/runtime/event-sources/electron-downloads";
import { publishElectronPowerSource } from "@/runtime/event-sources/electron-power";
import { publishElectronWindowAttentionSource } from "@/runtime/event-sources/electron-window-attention";
import { publishWindowOnlineSource } from "@/runtime/event-sources/window-online";

interface UseEventBusInitParams {
  /** Resolved assistant id, or `null` when not yet loaded. */
  assistantId: string | null;
}

export function useEventBusInit({ assistantId }: UseEventBusInitParams): void {
  useEffect(() => {
    // The post-resume request counter is deliberately absent: React runs
    // descendant effects before ancestor ones, so a counter registered here
    // would open its window after in-tree subscribers had already fired their
    // resume requests. It installs from `lib/api-interceptors.ts` module scope.
    const unsubscribers = [
      publishVisibilitySource(),
      publishWindowOnlineSource(),
      publishCapacitorAppStateSource(),
      publishShareInboxSource(),
      publishElectronPowerSource(),
      publishElectronDeepLinksSource(),
      publishElectronDownloadsSource(),
      publishElectronConnectivitySource(),
      publishElectronWindowAttentionSource(),
      subscribeLifecycleDiagnostics(),
      setupQueryFocusManager(),
    ];
    return () => {
      for (const unsub of unsubscribers) {
        unsub();
      }
    };
  }, []);

  useEffect(() => {
    if (!assistantId) {
      return;
    }
    return sseService.attach(assistantId);
  }, [assistantId]);
}
