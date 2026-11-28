import { ipcRenderer } from "electron";

import { HOST_PROXY_FORWARD, type CadetBridge } from "@mycadet/ipc-contract";

export const hostProxyBridge: CadetBridge["hostProxy"] = {
  forward: (message) => {
    ipcRenderer.send(HOST_PROXY_FORWARD, message);
  },
};
