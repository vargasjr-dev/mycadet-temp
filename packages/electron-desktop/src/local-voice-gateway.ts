import { session } from "electron";
import {
  getGatewayUrl,
  getGuardianAccessToken,
  readLockfile,
  servedAssistantFromLockfile,
} from "@mycadet/local-mode";

import { isAllowedOrigin, resolveAllowedOrigin } from "./app-origin";
import { authorityCookieJar } from "./authority-cookie-jar";

export function localVoiceGateway(
  entry: ReturnType<typeof servedAssistantFromLockfile>,
): string | undefined {
  if (!entry || !["local", "docker", "apple-container"].includes(entry.cloud)) {
    return undefined;
  }
  return getGatewayUrl(entry);
}

export function installLocalVoiceGateway(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["ws://127.0.0.1/*"] },
    (details, callback) => {
      const url = new URL(details.url);
      if (!/^\/v1\/assistants\/[^/]+\/live-voice$/.test(url.pathname)) {
        callback({});
        return;
      }

      const entry = servedAssistantFromLockfile(readLockfile());
      const origin = localVoiceGateway(entry);
      if (
        !entry ||
        !origin ||
        !isAllowedOrigin(details.frame?.origin, resolveAllowedOrigin()) ||
        url.host !== new URL(origin).host ||
        url.pathname !==
          `/v1/assistants/${encodeURIComponent(entry.assistantId)}/live-voice`
      ) {
        callback({ cancel: true });
        return;
      }
      // Keep the guardian credential in main. Chromium WebSockets cannot
      // add an Authorization header from renderer JavaScript.
      void (async () => {
        const cookies = await authorityCookieJar.get(origin);
        const access = cookies.find(
          (cookie) => cookie.name === "cadet_web_access",
        );
        const token =
          access ?? (await getGuardianAccessToken(entry.assistantId));
        const active = servedAssistantFromLockfile(readLockfile());
        if (
          active?.assistantId !== entry.assistantId ||
          localVoiceGateway(active) !== origin ||
          !isAllowedOrigin(details.frame?.origin, resolveAllowedOrigin())
        ) {
          callback({ cancel: true });
          return;
        }
        if ("ok" in token && !token.ok) {
          callback({ cancel: true });
          return;
        }
        callback({
          requestHeaders: {
            ...details.requestHeaders,
            Authorization: `Bearer ${"value" in token ? token.value : token.accessToken}`,
          },
        });
      })().catch(() => callback({ cancel: true }));
    },
  );
}
