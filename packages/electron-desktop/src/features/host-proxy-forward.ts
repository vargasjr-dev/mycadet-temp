import {
  getGatewayUrl,
  getGuardianAccessToken,
  readLockfile,
} from "@mycadet/local-mode";

import log from "../app-logger";
import { HostProxyPoster } from "../host-proxy/poster";
import { dispatchMessage, type HostProxyRuntime } from "../host-proxy/router";
import type { HostProxySseMessage } from "../host-proxy/sse";

/**
 * Renderer-forwarded host-proxy frames.
 *
 * The shared assistant UI's event stream is a full peer of the main
 * process's daemon connection: with honest registration the hub routes
 * `host_*_request` frames targeted at the shell's client id to whichever
 * subscriber won, and that is often the renderer (it is the most recently
 * active surface). The frames are meaningless to the UI itself — the
 * executors live here — so the UI hands them up to the app shell, the app
 * shell hands them over the bridge, and this forwarder runs them through
 * the same dispatch the daemon connection feeds. Responses post from here
 * with the main process's own credentials; the daemon correlates by the
 * frame's `requestId`, not by sender.
 */
export const createHostProxyForwarder = (
  runtime: HostProxyRuntime,
): ((message: HostProxySseMessage) => void) => {
  return (message: HostProxySseMessage): void => {
    const lockfile = readLockfile();
    const entry = lockfile.assistants.find(
      (candidate) => candidate.assistantId === lockfile.activeAssistant,
    );
    if (!entry) {
      log.warn(
        "[host-proxy-forward] no active assistant; dropping forwarded frame",
        { type: message.type },
      );
      return;
    }

    // The guardian mint covers every topology — a paired assistant's token
    // file locally, the sandbox access token on Baseten — and the gateway
    // URL resolves per entry, so the result POST lands on the same
    // deployment the frame came from. Failing closed beats running a
    // command whose result can never reach the daemon.
    getGuardianAccessToken(entry.assistantId).then((token) => {
      if (!token.ok) {
        log.warn(
          "[host-proxy-forward] no credential; dropping forwarded frame",
          {
            type: message.type,
            status: token.status,
          },
        );
        return;
      }
      dispatchMessage(
        message,
        new HostProxyPoster({
          endpointBase: getGatewayUrl(entry),
          authHeaders: () => ({ Authorization: `Bearer ${token.accessToken}` }),
          clientHeaders: runtime.posterClientHeaders,
        }),
      );
    });
  };
};
