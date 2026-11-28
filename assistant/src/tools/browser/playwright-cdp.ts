import { isObjectRecord } from "../../util/object.js";

export interface PlaywrightCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, handler: (params: Record<string, unknown>) => void): void;
  detach(): Promise<void>;
}

/** Open a CDP session on a Playwright page without depending on its full API. */
export async function openPageCdpSession(
  page: unknown,
): Promise<PlaywrightCdpSession> {
  if (!isObjectRecord(page) || typeof page.context !== "function") {
    throw new TypeError("Browser page does not expose a Playwright context");
  }
  const context: unknown = page.context();
  if (!isObjectRecord(context) || typeof context.newCDPSession !== "function") {
    throw new TypeError("Browser context does not support CDP sessions");
  }
  const session: unknown = await context.newCDPSession(page);
  if (
    !isObjectRecord(session) ||
    typeof session.send !== "function" ||
    typeof session.detach !== "function"
  ) {
    throw new TypeError("Browser context returned an invalid CDP session");
  }
  const send = session.send.bind(session);
  const detach = session.detach.bind(session);
  // Session events are optional for callers that issue commands only.
  return {
    send(method, params) {
      return Promise.resolve(send(method, params));
    },
    on(event, handler) {
      if (typeof session.on === "function") {
        session.on(event, handler);
      }
    },
    detach() {
      return Promise.resolve(detach());
    },
  };
}
