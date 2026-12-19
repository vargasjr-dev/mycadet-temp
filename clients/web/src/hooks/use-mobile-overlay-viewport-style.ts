import { type CSSProperties } from "react";

import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import { useVisibleViewport } from "@/hooks/use-visible-viewport";

const SAFE_AREA_TOP =
  "var(--safe-area-inset-top, env(safe-area-inset-top, 0px))";
const SAFE_AREA_BOTTOM =
  "var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))";
const SAFE_AREA_LEFT =
  "var(--safe-area-inset-left, env(safe-area-inset-left, 0px))";
const SAFE_AREA_RIGHT =
  "var(--safe-area-inset-right, env(safe-area-inset-right, 0px))";

export function useMobileOverlayViewportStyle(): CSSProperties {
  const keyboardOpen = useKeyboardOpen();
  const visibleViewport = useVisibleViewport();

  if (keyboardOpen && visibleViewport) {
    return {
      position: "fixed",
      top: `${visibleViewport.offsetTop}px`,
      bottom: "auto",
      height: `${visibleViewport.height}px`,
      paddingTop: SAFE_AREA_TOP,
      paddingBottom: 0,
      paddingLeft: SAFE_AREA_LEFT,
      paddingRight: SAFE_AREA_RIGHT,
      ...effectiveBottomInsetVar("0px"),
    };
  }

  return {
    position: "fixed",
    top: "auto",
    bottom: 0,
    height: "100dvh",
    paddingTop: SAFE_AREA_TOP,
    paddingBottom: SAFE_AREA_BOTTOM,
    paddingLeft: SAFE_AREA_LEFT,
    paddingRight: SAFE_AREA_RIGHT,
    ...effectiveBottomInsetVar(SAFE_AREA_BOTTOM),
  };
}

// CSSProperties has no index signature for custom properties, hence the cast.
function effectiveBottomInsetVar(value: string): CSSProperties {
  return { "--overlay-safe-area-bottom": value } as CSSProperties;
}
