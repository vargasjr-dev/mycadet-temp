import { subscribe } from "@/lib/event-bus";
import { isElectron } from "@/runtime/is-electron";

/**
 * Forward host-proxy frames to the Electron main process.
 *
 * The shared assistant UI is a full peer on the daemon's event stream: with
 * honest registration, `host_*_request` frames targeted at the shell's
 * client id can land here instead of on the main process's own connection,
 * and the hub's most-recent-wins routing makes that the common case (the
 * renderer is usually the most recently active surface). The frames mean
 * nothing to the UI itself — the executors live in the main process — so
 * this source hands each one over the bridge and lets the main process run
 * it and post the result (the daemon correlates by `requestId`).
 *
 * No-op off Electron: a plain browser or Capacitor host has no bridge, and
 * the frames it receives are either broadcast copies the real target also
 * got or requests no local executor can serve.
 */
export const subscribeHostProxyForwardSource = (): (() => void) => {
  return subscribe("sse.event", ({ message }) => {
    const { type } = message;
    if (typeof type !== "string") {
      return;
    }
    if (!type.startsWith("host_")) {
      return;
    }
    if (!type.endsWith("_request") && !type.endsWith("_cancel")) {
      return;
    }
    if (!isElectron()) {
      return;
    }
    window.cadet?.hostProxy?.forward(message as Record<string, unknown>);
  });
};
