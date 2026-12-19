import { isElectron } from "@/runtime/is-electron";

export function isPopoutWindow(search: string): boolean {
  return search.includes("popout=1");
}

// Captured at module load, while the initial URL still carries `?popout=1`
// (in-window navigations drop the query).
const INITIAL_LOAD_IS_POPOUT = isPopoutWindow(window.location.search);

export function isPopoutWindowLifetime(): boolean {
  return INITIAL_LOAD_IS_POPOUT;
}

/**
 * Request the Electron host to open (or focus) a pop-out window for the given
 * conversation. No-ops on web and Capacitor iOS where pop-out windows don't
 * exist. Also no-ops gracefully on older Electron shells that predate the
 * popout channel.
 */
export async function openPopoutWindow(conversationId: string): Promise<void> {
  if (!isElectron()) {
    return;
  }
  await window.cadet?.popout?.open(conversationId);
}
