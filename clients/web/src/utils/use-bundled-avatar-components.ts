import { useEffect, useState } from "react";

import type { CharacterComponents } from "@/types/avatar";

// Module-level cache so the dynamic import resolves once per session even if
// multiple chips mount in parallel during the same render pass.
let cached: CharacterComponents | null = null;
let loadPromise: Promise<CharacterComponents> | null = null;

// Subscribers fire exactly once, when `cached` is first populated, so that
// hook instances that mounted *before* the load completed (and whose effect
// observed only the still-null state) re-render and pick up the new value
// instead of staying blank for their lifetime.
const subscribers = new Set<() => void>();

const RETRY_DELAY_MS = 3000;
let retryScheduled = false;

function loadBundledComponents(): Promise<CharacterComponents> {
  if (cached) {
    return Promise.resolve(cached);
  }
  if (loadPromise) {
    return loadPromise;
  }
  loadPromise = import("@/utils/avatar-bundled-components")
    .then((m) => {
      cached = m.BUNDLED_COMPONENTS;
      loadPromise = null;
      for (const cb of subscribers) {
        cb();
      }
      return cached;
    })
    .catch((err) => {
      loadPromise = null;
      // Schedule a single retry so already-mounted hooks recover from a
      // transient failure even when no new consumer arrives to trigger
      // another attempt. Gated on having active subscribers so we don't
      // burn the retry on a no-longer-visible UI.
      if (!retryScheduled && subscribers.size > 0) {
        retryScheduled = true;
        setTimeout(() => {
          if (!cached && subscribers.size > 0) {
            loadBundledComponents().catch(() => {
              // Final attempt; placeholder stands.
            });
          }
        }, RETRY_DELAY_MS);
      }
      throw err;
    });
  return loadPromise;
}

export function preloadBundledAvatarComponents(): void {
  void loadBundledComponents().catch(() => {
    // Best-effort warm-up; the hook's own retry path handles real failures.
  });
}

export function useBundledAvatarComponents(): CharacterComponents | null {
  const [, forceRender] = useState(0);

  useEffect(() => {
    if (cached) {
      return;
    }
    let cancelled = false;
    const onLoaded = () => {
      if (!cancelled) {
        forceRender((n) => n + 1);
      }
    };
    subscribers.add(onLoaded);
    void loadBundledComponents().catch(() => {
      // Swallowed here: the loader rethrows for any awaiting caller, so
      // anything wrapping this in a Suspense/ErrorBoundary will still see
      // the failure. The hook's job is just to stay in the placeholder
      // state until a future retry succeeds.
    });
    return () => {
      cancelled = true;
      subscribers.delete(onLoaded);
    };
  }, []);

  return cached;
}
