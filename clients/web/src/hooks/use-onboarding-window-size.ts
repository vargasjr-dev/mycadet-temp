import { useEffect } from "react";
import { useLocation } from "react-router";

import { setOnboardingWindow } from "@/runtime/main-window";

const COMPACT_PATH_PREFIXES = [
  "/assistant/onboarding/",
  "/assistant/welcome",
  "/assistant/review-terms",
  // The auth screens live under /account (account-level flows are shell
  // territory).
  "/account",
];

function isCompactRoute(pathname: string): boolean {
  return COMPACT_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function useOnboardingWindowSize(): void {
  const { pathname } = useLocation();
  const isCompact = isCompactRoute(pathname);

  useEffect(() => {
    void setOnboardingWindow(isCompact);
  }, [isCompact]);
}
