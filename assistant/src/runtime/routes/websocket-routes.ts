import type { MediaStreamCallSession } from "../../calls/media-stream-server.js";
import type { DesktopStreamBridge } from "../../desktop/desktop-stream-bridge.js";
import type { SttStreamSession } from "../../stt/stt-stream-session.js";

interface MediaStreamWebSocketData {
  wsType: "media-stream";
  callSessionId: string;
  session?: MediaStreamCallSession;
}

interface SttStreamWebSocketData {
  wsType: "stt-stream";
  provider?: string;
  mimeType: string;
  sampleRate?: number;
  sessionId: string;
  session?: SttStreamSession;
}

interface LiveVoiceWebSocketData {
  wsType: "live-voice";
  guardianPrincipalId?: string;
}

interface DesktopStreamWebSocketData {
  wsType: "desktop-stream";
  bridge?: DesktopStreamBridge;
}

export type AllWebSocketData =
  | MediaStreamWebSocketData
  | SttStreamWebSocketData
  | LiveVoiceWebSocketData
  | DesktopStreamWebSocketData;

export interface WebSocketRoute {
  endpoint: string;
  label: string;
  upgrade: (query: URLSearchParams) => AllWebSocketData | Response;
}

export const ROUTES: WebSocketRoute[] = [
  {
    endpoint: "calls/media-stream",
    label: "media-stream",
    upgrade: (query) => {
      const callSessionId = query.get("callSessionId");
      if (!callSessionId) {
        return new Response("Missing callSessionId", { status: 400 });
      }
      return {
        wsType: "media-stream",
        callSessionId,
      };
    },
  },
  {
    endpoint: "stt/stream",
    label: "STT stream",
    upgrade: (query) => {
      // provider is optional compatibility metadata; the runtime resolves
      // the streaming transcriber from config (`services.stt.provider`).
      const provider = query.get("provider") ?? undefined;
      const mimeType = query.get("mimeType");
      if (!mimeType) {
        return new Response("Missing required query parameter: mimeType", {
          status: 400,
        });
      }
      const sampleRateRaw = query.get("sampleRate");
      return {
        wsType: "stt-stream",
        provider,
        mimeType,
        sampleRate: sampleRateRaw ? parseInt(sampleRateRaw, 10) : undefined,
        sessionId: crypto.randomUUID(),
      };
    },
  },
  {
    endpoint: "live-voice",
    label: "live voice",
    upgrade: (query) => {
      const guardianPrincipalId = query.get("guardianPrincipalId")?.trim();
      return {
        wsType: "live-voice",
        ...(guardianPrincipalId ? { guardianPrincipalId } : {}),
      };
    },
  },
  {
    endpoint: "desktop/stream",
    label: "desktop stream",
    upgrade: () => ({ wsType: "desktop-stream" }),
  },
];
