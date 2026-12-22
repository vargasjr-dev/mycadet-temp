import { ipcRenderer } from "electron";

import { LOCAL_VOICE_CONNECT, type CadetBridge } from "@mycadet/ipc-contract";

export const localVoiceBridge: CadetBridge["localVoice"] = {
  connect(path, onEvent) {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      onEvent(data);
      if (data.type === "close") port1.close();
    };
    ipcRenderer.postMessage(LOCAL_VOICE_CONNECT, path, [port2]);
    return {
      send: (data) => port1.postMessage(data),
      close: () => port1.close(),
    };
  },
};
