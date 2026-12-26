import { afterEach, beforeEach } from "bun:test";

export class ProviderSocket extends EventTarget {
  readyState = 0;
  constructor(
    readonly url: URL,
    readonly options: unknown,
    private readonly onSend: (
      socket: ProviderSocket,
      data: string | Uint8Array,
    ) => void,
  ) {
    super();
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      }
    });
  }
  send(data: string | Uint8Array) {
    this.onSend(this, data);
  }
  receive(frame: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  }
  close() {
    if (this.readyState !== 3) {
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
    }
  }
}
export function useProviderSocket(
  host: string,
  onSend: (socket: ProviderSocket, data: string | Uint8Array) => void,
) {
  const sockets: ProviderSocket[] = [];
  let failure: Error | undefined;
  let original: typeof WebSocket;
  beforeEach(() => {
    original = globalThis.WebSocket;
    sockets.length = 0;
    failure = undefined;
    globalThis.WebSocket = new Proxy(original, {
      construct(target, args) {
        const url = new URL(String(args[0]));
        if (url.hostname !== host) {
          return Reflect.construct(target, args);
        }
        if (failure) {
          const error = failure;
          failure = undefined;
          throw error;
        }
        const socket = new ProviderSocket(url, args[1], onSend);
        sockets.push(socket);
        return socket;
      },
      get(target, key) {
        if (key === Symbol.hasInstance) {
          return (value: unknown) =>
            value instanceof ProviderSocket || value instanceof target;
        }
        return Reflect.get(target, key);
      },
    });
  });
  afterEach(() => {
    globalThis.WebSocket = original;
    for (const socket of sockets) {
      socket.close();
    }
  });
  return {
    sockets,
    failNext(error: Error) {
      failure = error;
    },
  };
}
