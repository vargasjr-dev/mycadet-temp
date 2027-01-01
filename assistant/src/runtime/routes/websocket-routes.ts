import type { MediaStreamCallSession } from "../../calls/media-stream-server.js";
import type { DesktopStreamBridge } from "../../desktop/desktop-stream-bridge.js";
import type { SttStreamSession } from "../../stt/stt-stream-session.js";
import type { BaseRouteDefinition } from "./types.js";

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

export interface WebSocketRouteDefinition extends BaseRouteDefinition {
  label: string;
  parse: (query: URLSearchParams) => AllWebSocketData | Response;
}

export const ROUTES: WebSocketRouteDefinition[] = [
  {
    operationId: "calls_media_stream",
    endpoint: "calls/media-stream",
    label: "media-stream",
    parse: (query) => {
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
    operationId: "stt_stream",
    endpoint: "stt/stream",
    label: "STT stream",
    parse: (query) => {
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
    operationId: "live_voice",
    endpoint: "live-voice",
    label: "live voice",
    parse: (query) => {
      const guardianPrincipalId = query.get("guardianPrincipalId")?.trim();
      return {
        wsType: "live-voice",
        ...(guardianPrincipalId ? { guardianPrincipalId } : {}),
      };
    },
  },
  {
    operationId: "desktop_stream",
    endpoint: "desktop/stream",
    label: "desktop stream",
    parse: () => ({ wsType: "desktop-stream" }),
  },
];
