import { getBrowserTimezone } from "@/utils/browser-timezone";
import { getDeviceSetting } from "@/utils/device-settings";

/**
 * Resolve the effective timezone: a trimmed `device:timezone` override when
 * present, otherwise the live browser zone.
 */
export function getEffectiveTimezone(): string {
  const override = getDeviceSetting("timezone", "").trim();
  if (override) {
    return override;
  }
  return getBrowserTimezone();
}
