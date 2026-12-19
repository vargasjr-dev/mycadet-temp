import type { MouseEvent } from "react";

import { openUrl } from "@/runtime/browser";
import { isNativePlatform } from "@/runtime/native-platform";

export function handleNativeAnchorClick(
  event: MouseEvent<HTMLAnchorElement>,
  href: string | undefined,
): void {
  if (!href || !isNativePlatform()) {
    return;
  }
  event.preventDefault();
  void openUrl(href);
}
