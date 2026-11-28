/**
 * The web bundle's write side of the host-navigation contract.
 *
 * Surfaces that live outside this bundle's url space (the account area —
 * the Doctor page, the assistant's management page) belong to the host
 * shell: the frame cannot steer there itself, so the request crosses over
 * a postMessage — `{ source: "mycadet-web-host-nav", path }` — which the
 * app shell honors only for `/account/*` paths (see the shell's
 * `assistant-frame`). The schema is the contract with the app side's
 * `HostNavigationSchema`; keep the two in lockstep.
 */

export function requestHostNavigation(path: string): void {
  // A standalone boot (no frame) is its own host — navigate directly.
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
