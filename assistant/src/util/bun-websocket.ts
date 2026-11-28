/** Open a Bun WebSocket with handshake headers. */
export function openBunWebSocket(
  url: string,
  options?: Bun.WebSocketOptions,
): WebSocket {
  const Socket = globalThis.WebSocket;
  if (typeof Socket !== "function") {
    throw new Error("global WebSocket is not available in this runtime");
  }
  if (options === undefined) {
    return new Socket(url);
  }

  // lib.dom takes precedence over Bun's constructor overload in this package.
  // Bun accepts these typed options at runtime as the second argument.
  const socket: unknown = Reflect.construct(Socket, [url, options]);
  if (!(socket instanceof Socket)) {
    throw new TypeError("WebSocket constructor returned an invalid socket");
  }
  return socket;
}
