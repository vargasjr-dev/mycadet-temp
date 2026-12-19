import type { NavigateFunction, NavigateOptions, To } from "react-router";

import { EDGE_SWIPE_SLIDE_MS } from "@/hooks/edge-swipe-motion";
import { isNativeMobile } from "@/runtime/platform-detection";

/**
 * Which way the pages travel. `push` moves deeper into a section (the new page
 * arrives from the trailing edge); `pop` returns toward the root.
 */
export type PageTransitionDirection = "push" | "pop";

/** Read by the `::view-transition-*` rules in `index.css`. */
const DIRECTION_ATTRIBUTE = "data-page-transition";

/**
 * How long the attribute outlives the navigation. Only the pseudo-elements
 * read it and they exist only mid-transition, so a stale value is inert; the
 * cleanup keeps the DOM honest rather than guarding anything.
 */
const ATTRIBUTE_CLEANUP_MS = EDGE_SWIPE_SLIDE_MS * 2;

let cleanupTimer: ReturnType<typeof setTimeout> | undefined;

function supportsViewTransitions(): boolean {
  return (
    typeof document !== "undefined" &&
    typeof document.startViewTransition === "function"
  );
}

/** Whether a navigation from here would animate, for callers that need to know. */
export function pageTransitionsEnabled(): boolean {
  return isNativeMobile() && supportsViewTransitions();
}

/**
 * Navigate with a directional slide where the cloud supports one, and
 * exactly like `navigate()` everywhere else.
 *
 * `viewTransition` is per-navigation rather than global so a route change that
 * should not animate (a redirect, a same-page param update) simply omits it.
 */
export function navigateWithPageTransition(
  navigate: NavigateFunction,
  to: To,
  direction: PageTransitionDirection,
  options?: NavigateOptions,
): void {
  if (!pageTransitionsEnabled()) {
    void navigate(to, options);
    return;
  }

  document.documentElement.setAttribute(DIRECTION_ATTRIBUTE, direction);
  if (cleanupTimer !== undefined) {
    clearTimeout(cleanupTimer);
  }
  cleanupTimer = setTimeout(() => {
    cleanupTimer = undefined;
    document.documentElement.removeAttribute(DIRECTION_ATTRIBUTE);
  }, ATTRIBUTE_CLEANUP_MS);

  void navigate(to, { ...options, viewTransition: true });
}

/** @internal Exposed for test isolation only. */
export function resetPageTransitionState(): void {
  if (cleanupTimer !== undefined) {
    clearTimeout(cleanupTimer);
    cleanupTimer = undefined;
  }
  document.documentElement.removeAttribute(DIRECTION_ATTRIBUTE);
}
