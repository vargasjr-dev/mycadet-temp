import { isElectron } from "@/runtime/is-electron";
import { detectElectronHostOS } from "@/runtime/platform-detection";

export function setDockBadge(count: number): void {
  if (!isElectron()) {
    return;
  }
  window.cadet?.dock.setBadge(count);
}

export function getUnreadBadgeSurface(): string {
  return detectElectronHostOS() === "windows" ? "taskbar icon" : "Dock icon";
}

export function supportsUnreadBadges(): boolean {
  return typeof window.cadet?.dock?.setBadge === "function";
}
