import { mintRandomId } from "@/lib/random-id";

const DEVICE_ID_STORAGE_KEY = "cadet.deviceId";

let cached: string | null = null;

export function getDeviceId(): string {
  if (cached) {
    return cached;
  }
  try {
    const stored = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (stored && stored.length > 0) {
      cached = stored;
      return cached;
    }
  } catch {
    /* best-effort read */
  }
  const id = mintRandomId();
  try {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, id);
  } catch {
  }
  cached = id;
  return cached;
}
