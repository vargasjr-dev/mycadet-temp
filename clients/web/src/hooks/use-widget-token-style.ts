import { useEffect, useState } from "react";

import { buildWidgetStyle } from "@/utils/widget-tokens";

const MAX_TOKEN_PROBE_FRAMES = 30;

export function useWidgetTokenStyle(theme: string): string {
  const [snapshot, setSnapshot] = useState(() => buildWidgetStyle(theme));
  const [snapshotTheme, setSnapshotTheme] = useState(theme);

  // The token values belong to the theme they were read under, so a theme flip
  // re-reads during render rather than showing the previous theme's document
  // for a frame.
  if (snapshotTheme !== theme) {
    setSnapshotTheme(theme);
    setSnapshot(buildWidgetStyle(theme));
  }

  useEffect(() => {
    if (snapshot.resolved || typeof requestAnimationFrame !== "function") {
      return;
    }
    let frames = 0;
    let handle = 0;
    const probe = () => {
      const next = buildWidgetStyle(theme);
      if (next.resolved) {
        setSnapshot(next);
        return;
      }
      frames += 1;
      if (frames >= MAX_TOKEN_PROBE_FRAMES) {
        return;
      }
      handle = requestAnimationFrame(probe);
    };
    handle = requestAnimationFrame(probe);
    return () => cancelAnimationFrame(handle);
  }, [theme, snapshot.resolved]);

  return snapshot.style;
}
