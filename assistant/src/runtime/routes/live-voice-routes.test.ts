import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { afterEach } from "bun:test";

import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { setLiveVoiceSessionManagerForTesting } from "../../live-voice/live-voice-manager.js";
import { LiveVoiceSessionManager } from "../../live-voice/live-voice-session-manager.js";
import { credentialKey } from "../../security/credential-key.js";

/**
 * Tests for the live-voice preflight and session-end routes.
 *
 * The preflight handler returns the live-voice credential readiness verdict
 * verbatim:
 * - ready → { status: "ready" }
 * - not-ready → passes through the missing gaps + userMessage
 *
 * The session-end route is the out-of-band recovery path (LUM-3440): it
 * reports whether it actually reclaimed the daemon's single live-voice slot.
 *
 */

const keys = useMemorySecureKeys();
beforeEach(() => {
  setConfig("services", {
    stt: { provider: "deepgram" },
    tts: {
      provider: "fish-audio",
      providers: { "fish-audio": { referenceId: "ref" } },
    },
  });
  keys[credentialKey("deepgram", "api_key")] = "test";
  keys[credentialKey("fish-audio", "api_key")] = "test";
});

afterEach(() => setLiveVoiceSessionManagerForTesting(null));
const { ROUTES } = await import("./live-voice-routes.js");

const preflightRoute = ROUTES.find(
  (r) => r.operationId === "live_voice_preflight_post",
)!;

const sessionEndRoute = ROUTES.find(
  (r) => r.operationId === "live_voice_session_end_post",
)!;

describe("live_voice_preflight_post", () => {
  test("returns { status: 'ready' } when readiness reports ready", async () => {
    const result = await preflightRoute.handler({});

    expect(result).toEqual({ status: "ready" });
  });

  test("passes through the missing list and userMessage when not-ready", async () => {
    delete keys[credentialKey("deepgram", "api_key")];

    const result = await preflightRoute.handler({});

    expect(result).toMatchObject({
      status: "not-ready",
      missing: [{ kind: "stt", providerId: "deepgram" }],
      userMessage: expect.stringContaining("deepgram"),
    });
  });

  test("resolves readiness without touching persisted config", async () => {
    const config = join(process.env.CADET_WORKSPACE_DIR!, "config.json");
    const before = readFileSync(config, "utf8");
    await preflightRoute.handler({});

    expect(readFileSync(config, "utf8")).toBe(before);
  });
});

describe("live_voice_session_end_post", () => {
  test("reports the session it reclaimed", async () => {
    const events: unknown[] = [];
    const manager = new LiveVoiceSessionManager({
      createSessionId: () => "session-1",
      createSession: () => ({
        start: () => {
          events.push("started");
        },
        handleClientFrame: (frame) => {
          events.push(frame);
        },
        handleBinaryAudio: (data) => {
          events.push(data);
        },
        close: () => {
          events.push("closed");
        },
      }),
    });
    setLiveVoiceSessionManagerForTesting(manager);
    await manager.startSession(
      {
        type: "start",
        conversationId: "conv-1",
        audio: { mimeType: "audio/pcm", sampleRate: 24000, channels: 1 },
      },
      {
        sendFrame: (frame) => {
          events.push(frame);
        },
      },
    );

    const result = await sessionEndRoute.handler({});

    expect(result).toEqual({ ended: true, sessionId: "session-1" });
    expect(manager.activeSessionId).toBeNull();
    expect(events).toContain("closed");
  });

  test("reports no session rather than failing when the slot is free", async () => {
    const result = await sessionEndRoute.handler({});

    expect(result).toEqual({ ended: false, sessionId: null });
  });
});
