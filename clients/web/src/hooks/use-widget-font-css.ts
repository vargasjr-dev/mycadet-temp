import { useEffect, useSyncExternalStore } from "react";

import {
  ensureWidgetFontCss,
  getWidgetFontCss,
  subscribeWidgetFontCss,
} from "@/utils/widget-fonts";

export function useWidgetFontCss(): string {
  useEffect(() => {
    void ensureWidgetFontCss();
  }, []);
  return useSyncExternalStore(
    subscribeWidgetFontCss,
    getWidgetFontCss,
    () => "",
  );
}
