export function forwardHostProxyFrame(message: unknown): void {
  if (window.parent === window) {
    return;
  }
  window.parent.postMessage(
    { source: "mycadet-web-host-proxy-forward", message },
    window.location.origin,
  );
}
