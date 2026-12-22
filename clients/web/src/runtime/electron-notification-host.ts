/** Desktop notification capabilities live in the top-level preload. */
export function getElectronNotificationHost(): Window["cadet"] {
  if (typeof window === "undefined") {
    return undefined;
  }
  if (window.cadet?.platform === "electron") {
    return window.cadet;
  }
  try {
    const parent = window.parent;
    if (
      parent !== window &&
      parent.location.protocol === window.location.protocol &&
      parent.location.host === window.location.host &&
      parent.cadet?.platform === "electron"
    ) {
      return parent.cadet;
    }
  } catch {
    // A cross-origin embed has no access to the desktop preload.
  }
  return undefined;
}
