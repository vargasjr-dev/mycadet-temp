import { useCallback, useEffect, useState } from "react";

import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { watchDeviceSetting } from "@/utils/device-settings";
import { getEffectiveTimezone } from "@/utils/effective-timezone";

/** Returns the live effective timezone, updating on focus/resume/override changes. */
export function useEffectiveTimezone(): string {
  const [tz, setTz] = useState(getEffectiveTimezone);

  const refresh = useCallback(() => {
    setTz((prev) => {
      const next = getEffectiveTimezone();
      return next === prev ? prev : next;
    });
  }, []);

  useBusSubscription("app.resume", refresh);

  useEffect(() => {
    window.addEventListener("focus", refresh);
    const unwatch = watchDeviceSetting("timezone", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      unwatch();
    };
  }, [refresh]);

  return tz;
}
