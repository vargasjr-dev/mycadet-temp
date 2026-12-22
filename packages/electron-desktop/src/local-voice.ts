import { z } from "zod";
import { LOCAL_VOICE_CONNECT } from "@mycadet/ipc-contract";
import {
  getGatewayUrl,
  getGuardianAccessToken,
  readLockfile,
  servedAssistantFromLockfile,
} from "@mycadet/local-mode";

import { isLoopbackGatewayCloud } from "@mycadet/local-mode/contract";

import { authorityCookieJar } from "./authority-cookie-jar";
import { on } from "./ipc";

type ServedAssistant = NonNullable<
  ReturnType<typeof servedAssistantFromLockfile>
>;

export function supportsLocalVoice(
  entry: ServedAssistant | undefined,
): entry is ServedAssistant {
  return !!entry && isLoopbackGatewayCloud(entry.cloud);
}

export function installLocalVoice(): void {
  on(LOCAL_VOICE_CONNECT, z.tuple([z.string().max(2048)]), ([path], event) => {
    const port = event.ports[0];
    if (!port) return;
    let socket: WebSocket | undefined;
    let closed = false;
    port.on("close", () => {
      closed = true;
      socket?.close();
    });
    port.on("message", ({ data }) => {
      if (
        socket?.readyState === WebSocket.OPEN &&
        (typeof data === "string" || data instanceof ArrayBuffer)
      ) {
        socket.send(data);
      }
    });
    port.start();

    const fail = () => {
      if (closed) return;
      port.postMessage({
        type: "close",
        code: 1008,
        reason: "Local voice unavailable",
      });
      port.close();
    };
    void (async () => {
      const entry = servedAssistantFromLockfile(readLockfile());
      if (!supportsLocalVoice(entry) || !path.startsWith("/v1/assistants/")) {
        fail();
        return;
      }
      const origin = new URL(getGatewayUrl(entry));
      const expectedPath = `/v1/assistants/${encodeURIComponent(entry.assistantId)}/live-voice`;
      const target = new URL(path, origin);
      if (target.origin !== origin.origin || target.pathname !== expectedPath) {
        fail();
        return;
      }

      const cookies = await authorityCookieJar.get(origin.origin);
      const access = cookies.find(
        (cookie) => cookie.name === "cadet_web_access",
      );
      const token =
        access?.value ??
        (await getGuardianAccessToken(entry.assistantId).then((result) =>
          result.ok ? result.accessToken : undefined,
        ));
      const active = servedAssistantFromLockfile(readLockfile());
      if (closed) return;
      if (
        !token ||
        !active ||
        active.assistantId !== entry.assistantId ||
        getGatewayUrl(active) !== origin.origin
      ) {
        fail();
        return;
      }
      target.protocol = "ws:";
      // Rebuild the query so the frame controls only the conversation id.
      const conversationId = target.searchParams.get("conversationId");
      target.search = "";
      target.hash = "";
      if (conversationId)
        target.searchParams.set("conversationId", conversationId);
      target.searchParams.set("token", token);

      socket = new WebSocket(target);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => !closed && port.postMessage({ type: "open" });
      socket.onmessage = ({ data }) =>
        !closed && port.postMessage({ type: "message", data });
      socket.onerror = () => !closed && port.postMessage({ type: "error" });
      socket.onclose = ({ code, reason }) => {
        if (closed) return;
        port.postMessage({ type: "close", code, reason });
        port.close();
      };
    })().catch(fail);
  });
}
