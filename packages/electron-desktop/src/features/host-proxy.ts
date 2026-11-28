/**
 * Installs the shared host-proxy bridge so daemon host_* requests reach
 * the executors. The runtime is the shared portable body, and so is the
 * wiring: the darwin client answers computer-use in this process (the
 * companion surface it draws on is a window the helper cannot see) and
 * everywhere else the native-helper proxy answers — it fails closed where
 * no helper binary exists.
 */

import { app } from "electron";
import { z } from "zod";

import { HOST_PROXY_FORWARD } from "@mycadet/ipc-contract";

import { on } from "../ipc";

import { createHostProxyForwarder } from "./host-proxy-forward";
import { createHostProxyRuntime } from "../host-proxy/runtime";
import { installHostProxyBridge } from "../host-proxy/router";

import log from "../app-logger";
import { computerUseExecutors } from "./computer-use-actions";

export const install = (interfaceId: string): void => {
  // Deferred one microtask: capability modules install synchronously in
  // path order, and the bridge seeds its connections from the lockfile,
  // which the presence module (sorted later) fills with its initial
  // synchronous read. Deferring lets the bridge observe assistants already
  // present at startup.
  queueMicrotask(() => {
    installBridge(interfaceId);
  });
};

const installBridge = (interfaceId: string): void => {
  const cu = computerUseExecutors();
  const runtime = createHostProxyRuntime({
    interfaceId,
    hostCu: { executor: cu.host_cu, teardown: cu.teardown },
    logger: log,
  });
  const teardown = installHostProxyBridge(runtime);
  installForwardListener(runtime);
  app.once("before-quit", teardown);
};

/**
 * Renderer-forwarded frames: the shared UI's event stream receives
 * `host_*_request` frames targeted at its client id, hands them up to the
 * app shell, and the shell posts them over the bridge. See
 * `./host-proxy-forward` for the dispatch and response path.
 */
const installForwardListener = (
  runtime: ReturnType<typeof createHostProxyRuntime>,
): void => {
  const forward = createHostProxyForwarder(runtime);
  on(
    HOST_PROXY_FORWARD,
    z.tuple([z.object({ type: z.string() }).passthrough()]),
    ([message]) => {
      forward(message);
    },
  );
};
