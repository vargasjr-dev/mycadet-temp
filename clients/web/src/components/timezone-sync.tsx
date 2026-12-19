import { useCallback, useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";

import { client } from "@/generated/gateway/client.gen";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { getBrowserTimezone } from "@/utils/browser-timezone";
import { useEffectiveTimezone } from "@/utils/use-effective-timezone";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

export function TimezoneSync(): null {
  // Reactivity trigger only: this value changes whenever the browser zone
  // changes, re-running the effect below. The detected value is re-read
  // imperatively inside `trySync` from `getBrowserTimezone()`.
  const effectiveTz = useEffectiveTimezone();
  const assistantId = useActiveAssistantId();

  const { mutateAsync: patchTimezone } = useMutation({
    mutationFn: async (vars: {
      assistantId: string;
      detectedTimezone: string;
    }) => {
      await client.patch({
        url: `/v1/assistants/{assistant_id}/config`,
        path: { assistant_id: vars.assistantId },
        body: { ui: { detectedTimezone: vars.detectedTimezone } },
        throwOnError: true,
      });
    },
    retry: 3,
    retryDelay: (attempt) => Math.min(1_000 * 2 ** attempt, 10_000),
  });

  // Dedupe key of the last *successful* sync (`${assistantId}:${detectedTimezone}`,
  // so switching assistants re-syncs even when the zone is unchanged). Only
  // advanced on success, so a failed sync stays "unsynced".
  const lastSyncedRef = useRef<string | null>(null);

  // Write serialization: at most one PATCH in flight. `inFlightRef` guards
  // overlap; `pendingKeyRef` holds the latest desired key while a PATCH is in
  // flight so the queue can drain to it on settle.
  const inFlightRef = useRef(false);
  const pendingKeyRef = useRef<string | null>(null);

  // Hold the live assistant id so resume/focus handlers (which capture
  // `trySync` once) always target the current assistant. Assigned in an
  // effect (never during render) to avoid mutating a ref while rendering.
  const assistantIdRef = useRef(assistantId);
  useEffect(() => {
    assistantIdRef.current = assistantId;
  }, [assistantId]);

  // Stable indirection so `trySync`'s `.finally` drain can call the latest
  // `trySync` without referencing `const trySync` inside its own initializer
  // (which would be a temporal-dead-zone access).
  const trySyncRef = useRef<() => void>(() => {});

  const trySync = useCallback(() => {
    const currentAssistantId = assistantIdRef.current;
    const detectedTimezone = getBrowserTimezone();
    if (!currentAssistantId || !detectedTimezone) {
      return;
    }

    const key = `${currentAssistantId}:${detectedTimezone}`;
    if (lastSyncedRef.current === key) {
      return;
    }

    // A PATCH is already running: just record the latest desired target so
    // the in-flight PATCH drains to it on settle (no overlapping writes).
    if (inFlightRef.current) {
      pendingKeyRef.current = key;
      return;
    }

    inFlightRef.current = true;
    pendingKeyRef.current = null;

    // Fire-and-forget background sync, silent on error. Record the key only
    // on success; on settle, drain any newer target requested while in flight.
    patchTimezone({ assistantId: currentAssistantId, detectedTimezone })
      .then(() => {
        lastSyncedRef.current = key;
      })
      .catch(() => {
      })
      .finally(() => {
        inFlightRef.current = false;
        const pending = pendingKeyRef.current;
        pendingKeyRef.current = null;
        if (pending && pending !== key) {
          trySyncRef.current();
        }
      });
  }, [patchTimezone]);

  // Keep the drain indirection pointed at the latest `trySync`. Assigned in an
  // effect (never during render) for the same "no refs during render" reason.
  useEffect(() => {
    trySyncRef.current = trySync;
  }, [trySync]);

  // Reactive path: zone or assistant change.
  useEffect(() => {
    trySync();
  }, [effectiveTz, assistantId, trySync]);

  // Resume/focus path: retry a previously failed sync even when the zone is
  // unchanged. A successful prior sync makes this a no-op.
  useBusSubscription("app.resume", trySync);
  useEffect(() => {
    window.addEventListener("focus", trySync);
    return () => window.removeEventListener("focus", trySync);
  }, [trySync]);

  return null;
}
