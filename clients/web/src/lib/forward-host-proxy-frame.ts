/**
 * Ask the app shell to run a host-proxy frame through the desktop main
 * process's executors.
 *
 * The shared UI is a full peer on the daemon's event stream: with honest
 * registration, `host_*_request` frames targeted at the shell's client id
 * land here as often as on the main process's own connection (the renderer
 * is usually the most recently active surface). The frames mean nothing to
 * the UI itself, so they go up to the app shell, which owns the
 * `cadet.hostProxy` bridge. No-op when not embedded — a plain browser or
 * Capacitor host has no app shell to ask.
 */
export function forwardHostProxyFrame(message: unknown): void {
  if (window.parent === window) {
    return;
  }
  window.parent.postMessage(
    { source: "mycadet-web-host-proxy-forward", message },
    window.location.origin,
  );
}
