import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { useCompletedMigrations } from "../__tests__/helpers/completed-migrations.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import type {
  StreamingTranscriber,
  SttStreamServerEvent,
} from "../stt/types.js";
import { openBunWebSocket } from "./bun-websocket.js";

// Only the streaming transport is replaced. Preflight resolves a transcriber before the session starts its own.
let shellMocksActive = false;

const realSttResolveModule = {
  ...(await import("../providers/speech-to-text/resolve.js")),
};
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { credentialKey } from "../security/credential-key.js";

class MockStreamingTranscriber implements StreamingTranscriber {
  readonly providerId = "deepgram" as const;
  readonly boundaryId = "daemon-streaming" as const;
  readonly audioChunks: number[][] = [];
  readonly mimeTypes: string[] = [];
  started = false;
  private onEvent: ((event: SttStreamServerEvent) => void) | null = null;

  async start(onEvent: (event: SttStreamServerEvent) => void): Promise<void> {
    this.started = true;
    this.onEvent = onEvent;
  }

  sendAudio(audio: Buffer, mimeType: string): void {
    this.audioChunks.push([...audio]);
    this.mimeTypes.push(mimeType);
    this.onEvent?.({
      type: "partial",
      text: `partial-${this.audioChunks.length}`,
    });
  }

  stop(): void {
    this.onEvent?.({ type: "closed" });
  }
}

const resolvedTranscribers: MockStreamingTranscriber[] = [];
function createResolvedTranscriber(): MockStreamingTranscriber {
  const transcriber = new MockStreamingTranscriber();
  resolvedTranscribers.push(transcriber);
  return transcriber;
}

let resolveStreamingTranscriberImpl = async () => createResolvedTranscriber();
const resolveStreamingTranscriberMock = mock(
  (
    options?: Parameters<
      typeof realSttResolveModule.resolveStreamingTranscriber
    >[0],
  ) =>
    shellMocksActive
      ? resolveStreamingTranscriberImpl()
      : realSttResolveModule.resolveStreamingTranscriber(options),
);

mock.module("../providers/speech-to-text/resolve.js", () => ({
  ...realSttResolveModule,
  resolveStreamingTranscriber: resolveStreamingTranscriberMock,
}));

import {
  actorIdentityHeaders,
  gatewayIdentityHeaders,
  upgradeHeaders,
  waitForClose,
} from "../runtime/__tests__/runtime-ws-test-utils.js";
import { RuntimeHttpServer } from "../runtime/http-server.js";

type JsonFrame = Record<string, unknown>;

function startFrame(conversationId = "conversation-123"): string {
  return JSON.stringify({
    type: "start",
    conversationId,
    audio: {
      mimeType: "audio/pcm",
      sampleRate: 24_000,
      channels: 1,
    },
  });
}

async function waitForOpen(ws: WebSocket, timeoutMs = 2000): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket open"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("WebSocket failed to open"));
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
  });
}

async function waitForJsonFrame(
  ws: WebSocket,
  timeoutMs = 2000,
): Promise<JsonFrame> {
  await waitForOpen(ws, timeoutMs);
  return await new Promise<JsonFrame>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
    };
    const onMessage = (event: MessageEvent) => {
      cleanup();
      const data = event.data;
      if (typeof data !== "string") {
        reject(new Error("Expected text WebSocket message"));
        return;
      }
      try {
        resolve(jsonObjectSchema.parse(JSON.parse(data)));
      } catch (error) {
        reject(error);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before message"));
    };
    const onError = () => {
      cleanup();
      reject(new Error("WebSocket errored before message"));
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
  });
}

function closeClient(ws: WebSocket): void {
  if (
    ws.readyState === WebSocket.CONNECTING ||
    ws.readyState === WebSocket.OPEN
  ) {
    ws.close(1000, "test shutdown");
  }
}

useCompletedMigrations();

describe("RuntimeHttpServer live voice WebSocket shell", () => {
  let server: RuntimeHttpServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let clients: WebSocket[];

  beforeAll(() => {
    shellMocksActive = true;
  });

  afterAll(() => {
    shellMocksActive = false;
  });

  beforeEach(async () => {
    setConfig("services", {
      stt: { provider: "deepgram" },
      tts: {
        provider: "fish-audio",
        providers: { "fish-audio": { referenceId: "ref" } },
      },
    });
    useMemorySecureKeys({
      [credentialKey("deepgram", "api_key")]: "test",
      [credentialKey("fish-audio", "api_key")]: "test",
    });
    resolveStreamingTranscriberImpl = async () => createResolvedTranscriber();
    resolveStreamingTranscriberMock.mockClear();
    resolvedTranscribers.length = 0;
    clients = [];
    const port = 21100 + Math.floor(Math.random() * 300);
    server = new RuntimeHttpServer({ port, hostname: "127.0.0.1" });
    await server.start();
    baseUrl = `http://127.0.0.1:${server.actualPort}`;
    wsBaseUrl = `ws://127.0.0.1:${server.actualPort}`;
  });

  afterEach(async () => {
    for (const client of clients) {
      closeClient(client);
    }
    await server.stop();
  });

  function openLiveVoiceClient(): WebSocket {
    const ws = openBunWebSocket(`${wsBaseUrl}/v1/live-voice`, {
      headers: gatewayIdentityHeaders,
    });
    clients.push(ws);
    return ws;
  }

  test("rejects unauthorized upgrades before creating a WebSocket", async () => {
    const missingIdentity = await fetch(`${baseUrl}/v1/live-voice`, {
      headers: upgradeHeaders,
    });
    expect(missingIdentity.status).toBe(401);

    const actorIdentity = await fetch(`${baseUrl}/v1/live-voice`, {
      headers: { ...upgradeHeaders, ...actorIdentityHeaders },
    });
    expect(actorIdentity.status).toBe(401);

    const externalOrigin = await fetch(`${baseUrl}/v1/live-voice`, {
      headers: {
        ...upgradeHeaders,
        ...gatewayIdentityHeaders,
        Origin: "https://external.example.com",
      },
    });
    expect(externalOrigin.status).toBe(403);
  });

  test("routes start and audio frames through the real live voice session", async () => {
    const ws = openLiveVoiceClient();
    await waitForOpen(ws);

    ws.send(startFrame("conversation-ready"));
    const ready = await waitForJsonFrame(ws);

    expect(ready).toMatchObject({
      type: "ready",
      seq: 1,
      conversationId: "conversation-ready",
    });
    expect(typeof ready.sessionId).toBe("string");
    // The config default is "multi", so the session carries a language into
    // the resolver rather than leaving it to be inferred downstream.
    expect(resolveStreamingTranscriberMock).toHaveBeenCalledWith({
      sampleRate: 24_000,
      providerId: "deepgram",
      language: "multi",
    });
    expect(resolvedTranscribers.filter((t) => t.started)).toHaveLength(1);
    expect(resolvedTranscribers.find((t) => t.started)?.started).toBe(true);

    ws.send(new Uint8Array([1, 2, 3]));
    const partial = await waitForJsonFrame(ws);
    expect(partial).toMatchObject({
      type: "stt_partial",
      seq: 2,
      text: "partial-1",
    });
    expect(resolvedTranscribers.find((t) => t.started)?.audioChunks).toEqual([
      [1, 2, 3],
    ]);
    expect(resolvedTranscribers.find((t) => t.started)?.mimeTypes).toEqual([
      "audio/pcm",
    ]);
  });

  test("sends an error for malformed frames and can still start", async () => {
    const ws = openLiveVoiceClient();
    await waitForOpen(ws);

    ws.send("{");
    const error = await waitForJsonFrame(ws);
    expect(error).toMatchObject({
      type: "error",
      seq: 1,
      code: "invalid_json",
    });

    ws.send(startFrame("conversation-after-error"));
    const ready = await waitForJsonFrame(ws);
    expect(ready).toMatchObject({
      type: "ready",
      conversationId: "conversation-after-error",
    });
    expect(typeof ready.sessionId).toBe("string");
    if (typeof ready.seq !== "number" || typeof error.seq !== "number") {
      throw new Error("Expected numeric sequence numbers on both frames");
    }
    expect(ready.seq).toBeGreaterThan(error.seq);
  });

  test("releases the session lock when the WebSocket closes", async () => {
    const first = openLiveVoiceClient();
    const second = openLiveVoiceClient();
    await Promise.all([waitForOpen(first), waitForOpen(second)]);

    first.send(startFrame("conversation-first"));
    const firstReady = await waitForJsonFrame(first);
    expect(firstReady.type).toBe("ready");

    second.send(startFrame("conversation-second"));
    const busy = await waitForJsonFrame(second);
    expect(busy).toMatchObject({
      type: "busy",
      activeSessionId: firstReady.sessionId,
    });

    first.close(1000, "client finished");
    await waitForClose(first);

    second.send(startFrame("conversation-second"));
    const secondReady = await waitForJsonFrame(second);
    expect(secondReady).toMatchObject({
      type: "ready",
      conversationId: "conversation-second",
    });
    expect(secondReady.sessionId).not.toBe(firstReady.sessionId);
  });

  test("releases the session lock after startup STT failure without WebSocket close", async () => {
    let attempts = 0;
    resolveStreamingTranscriberImpl = async () => {
      attempts += 1;
      if (attempts === 2) {
        throw new Error("Deepgram credentials missing");
      }
      return createResolvedTranscriber();
    };
    const ws = openLiveVoiceClient();
    await waitForOpen(ws);

    ws.send(startFrame("conversation-failed"));
    // ready precedes the arm: the STT connection is established in the
    // background, so its failure surfaces as a post-ready error frame.
    const readyBeforeFailure = await waitForJsonFrame(ws);
    expect(readyBeforeFailure).toMatchObject({
      type: "ready",
      conversationId: "conversation-failed",
    });
    const error = await waitForJsonFrame(ws);
    expect(error).toMatchObject({
      type: "error",
      code: "invalid_field",
      message: expect.stringContaining("Deepgram credentials missing"),
    });

    ws.send(startFrame("conversation-retry"));
    const ready = await waitForJsonFrame(ws);

    expect(ready).toMatchObject({
      type: "ready",
      conversationId: "conversation-retry",
    });
    expect(typeof ready.sessionId).toBe("string");

    expect(resolvedTranscribers.filter((t) => t.started)).toHaveLength(1);
    expect(resolvedTranscribers.find((t) => t.started)?.started).toBe(true);
  });
});
