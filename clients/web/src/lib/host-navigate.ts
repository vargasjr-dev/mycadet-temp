export function requestHostNavigation(path: string): void {
  if (window.parent === window) {
    window.location.assign(path);
    return;
  }
  try {
    window.parent.postMessage({ source: "mycadet-web-host-nav", path }, "*");
  } catch {
    // A dead or denied parent must never break in-iframe flows.
  }
}
