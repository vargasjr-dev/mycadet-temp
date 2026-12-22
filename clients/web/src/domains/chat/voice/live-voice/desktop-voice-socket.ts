import { getElectronHost } from "@/runtime/electron-host";

export interface VoiceSocket {
  binaryType: BinaryType;
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string | ArrayBuffer): void;
  close(): void;
}

export function openDesktopVoiceSocket(path: string): VoiceSocket {
  // The assistant frame is same-origin with the app's preload.
  const bridge = getElectronHost()?.localVoice;
  if (!bridge) {
    throw new Error("This desktop app does not support local Voice Mode.");
  }
  let readyState: number = WebSocket.CONNECTING;
  const socket: VoiceSocket = {
    binaryType: "arraybuffer",
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => transport.send(data),
    close: () => {
      readyState = WebSocket.CLOSED;
      transport.close();
    },
  };
  const transport = bridge.connect(path, (event) => {
    if (readyState === WebSocket.CLOSED) {
      return;
    }
    switch (event.type) {
      case "open":
        readyState = WebSocket.OPEN;
        socket.onopen?.(new Event("open"));
        break;
      case "message":
        socket.onmessage?.(new MessageEvent("message", { data: event.data }));
        break;
      case "error":
        socket.onerror?.(new Event("error"));
        break;
      case "close":
        readyState = WebSocket.CLOSED;
        socket.onclose?.(
          new CloseEvent("close", { code: event.code, reason: event.reason }),
        );
        break;
    }
  });
  return socket;
}
