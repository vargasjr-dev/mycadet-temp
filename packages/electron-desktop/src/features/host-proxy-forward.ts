import {
  getGatewayUrl,
  getGuardianAccessToken,
  readLockfile,
} from "@mycadet/local-mode";

import { HostProxyPoster } from "../host-proxy/poster";
import {
  dispatchHostProxyMessage,
  type HostProxyLogger,
  type HostProxyRuntime,
} from "../host-proxy/router";
import type { HostProxySseMessage } from "../host-proxy/sse";

/**
 * Renderer-forwarded host-proxy frames.
 *
 * The shared assistant UI's event stream is a full peer of the main
 * process's daemon connection: with honest registration the hub routes
 * `host_*_request` frames targeted at the shell's client id to whichever
 * subscriber won, and that is often the renderer (it is the most recently
 * active surface). The frames are meaningless to the UI itself — the
 * executors live here — so the renderer hands them over this bridge and the
 * main process runs them through the same dispatch the daemon connection
 * feeds. Responses post from here with the main process's own credentials;
 * the daemon correlates by the frame's `requestId`, not by sender.
 */

export interface HostProxyForwarderSources {
  runtime: HostProxyRuntime;
  logger: HostProxyLogger;
  /**
   * The lockfile read (`@mycadet/local-mode`'s, in production). Injectable
   * for tests.
   */
  readLockfile?: typeof readLockfile;
  getGatewayUrl?: typeof getGatewayUrl;
  getGuardianAccessToken?: typeof getGuardianAccessToken;
  /** The dispatch sink. Injectable for tests. */
  dispatch?: (message: HostProxySseMessage, poster: HostProxyPoster) => void;
}

/**
 * Build the forward sink. Returns false when the frame could not be served
 * — no active assistant in the lockfile, or no credential to post results
 * with — so the caller can log. Failing closed beats running a command
 * whose result can never reach the daemon.
 */
export const createHostProxyForwarder = (
  sources: HostProxyForwarderSources,
): ((message: HostProxySseMessage) => boolean) => {
  const readLockfileFn = sources.readLockfile ?? readLockfile;
  const getGatewayUrlFn = sources.getGatewayUrl ?? getGatewayUrl;
  const mintTokenFn = sources.getGuardianAccessToken ?? getGuardianAccessToken;
  const dispatchFn =
    sources.dispatch ??
    ((message: HostProxySseMessage, poster: HostProxyPoster) =>
      dispatchHostProxyMessage(message, poster));

  return (message: HostProxySseMessage): boolean => {
    const lockfile = readLockfileFn();
    const entry = lockfile.assistants.find(
      (candidate) => candidate.assistantId === lockfile.activeAssistant,
    );
    if (!entry) {
      sources.logger.warn(
        "[host-proxy-forward] no active assistant; dropping forwarded frame",
        { type: message.type },
      );
      return false;
    }

    void (async () => {
      // The guardian mint covers every topology — a paired assistant's token
      // file locally, the sandbox access token on Baseten — and the gateway
      // URL resolves per entry, so the result POST lands on the same
      // deployment the frame came from.
      const token = await mintTokenFn(entry.assistantId);
      if (!token.ok) {
        sources.logger.warn(
          "[host-proxy-forward] no credential; dropping forwarded frame",
          { type: message.type, status: token.status },
        );
        return;
      }
      const poster = new HostProxyPoster({
        endpointBase: getGatewayUrlFn(entry),
        authHeaders: () => ({ Authorization: `Bearer ${token.accessToken}` }),
        clientHeaders: sources.runtime.posterClientHeaders,
      });
      dispatchFn(message, poster);
    })();

    return true;
  };
};
