import { useState } from "react";

import { WindowsMenuBar } from "@/components/windows-menu-bar";
import { WINDOWS_TITLE_BAR_CONTROL_CLEARANCE_PX } from "@/runtime/electron-window-chrome";
import { isPopoutWindow } from "@/runtime/popout-window";
import { detectElectronHostOS } from "@/runtime/platform-detection";
import { useTitleBarStore } from "@/stores/title-bar-store";

export function WindowDragRegion() {
  const inlineTitleBarActive = useTitleBarStore.use.inlineTitleBarActive();
  // Captured once at mount, mirroring `ChatLayout`: pop-out URLs carry the
  // flag only on initial load. This component mounts outside the router, so
  // it reads `window.location` directly rather than `useLocation`.
  const [isPopout] = useState(() => isPopoutWindow(window.location.search));
  const hostOS = detectElectronHostOS();
  if (hostOS === null) {
    return null;
  }
  // Linux keeps the native window manager decorations, so the renderer must
  // not add a second drag strip on top of that chrome.
  if (hostOS === "linux") {
    return null;
  }
  if (isPopout) {
    return null;
  }
  if (inlineTitleBarActive) {
    return null;
  }

  // On Windows the strip doubles as the menu-bar host: routes without the
  // inline chat title bar (settings, logs, onboarding) would otherwise have
  // no File/Edit/View menus at all, since the hidden native frame hides the
  // OS menu bar too. The strip already swallows pointer events in this band,
  // so the buttons claim no space that was interactive before.
  return (
    <div
      aria-hidden={hostOS === "windows" ? undefined : "true"}
      className={`fixed left-0 top-0 z-[100] h-7 [-webkit-app-region:drag] ${
        hostOS === "windows" ? "flex items-center pl-1" : "right-0"
      }`}
      style={
        hostOS === "windows"
          ? { right: WINDOWS_TITLE_BAR_CONTROL_CLEARANCE_PX }
          : undefined
      }
    >
      {hostOS === "windows" ? <WindowsMenuBar /> : null}
    </div>
  );
}
