import { Capacitor } from "@capacitor/core";

function applyInsets(insets: {
  top: number;
  right: number;
  bottom: number;
  left: number;
}) {
  const style = document.documentElement.style;
  style.setProperty("--safe-area-inset-top", `${insets.top}px`);
  style.setProperty("--safe-area-inset-right", `${insets.right}px`);
  style.setProperty("--safe-area-inset-bottom", `${insets.bottom}px`);
  style.setProperty("--safe-area-inset-left", `${insets.left}px`);
}

let initialized = false;

export async function initSafeAreaBridge(): Promise<void> {
  if (initialized) {
    return;
  }
  if (!Capacitor.isNativePlatform()) {
    return;
  }
  initialized = true;

  try {
    const { SafeArea } = await import("capacitor-plugin-safe-area");

    try {
      const { insets } = await SafeArea.getSafeAreaInsets();
      applyInsets(insets);
    } catch {
    }

    await SafeArea.addListener("safeAreaChanged", ({ insets: next }) => {
      applyInsets(next);
    });
  } catch {
  }
}
