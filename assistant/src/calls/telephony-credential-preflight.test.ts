import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { getConfig } from "../config/loader.js";
import { credentialKey } from "../security/credential-key.js";
import { setSecureKeyBackendForTesting } from "../security/secure-keys.js";
import { resolveTelephonyCredentialReadiness } from "./telephony-credential-preflight.js";

let keys: Record<string, string>;
beforeEach(() => {
  setConfig("services", {
    stt: { provider: "google-gemini" },
    tts: {
      provider: "elevenlabs",
      providers: { "fish-audio": { referenceId: "" } },
    },
  });
  keys = useMemorySecureKeys({
    [credentialKey("gemini", "api_key")]: "key",
    [credentialKey("elevenlabs", "api_key")]: "key",
  });
});
afterEach(() => {
  setSecureKeyBackendForTesting(undefined);
});
describe("resolveTelephonyCredentialReadiness", () => {
  test("STT supported + TTS playable → ready", async () => {
    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness).toEqual({ status: "ready" });
    // A playable configured provider never triggers the fallback scan.
  });

  test("STT missing-credentials → not-ready with an stt entry naming the provider", async () => {
    getConfig().services.stt.provider = "deepgram";

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness.status).toBe("not-ready");
    if (readiness.status !== "not-ready") {
      throw new Error("expected not-ready");
    }
    expect(readiness.missing).toEqual([
      {
        kind: "stt",
        providerId: "deepgram",
        reason: 'No API key configured for credential provider "deepgram"',
      },
    ]);
    expect(readiness.userMessage).toContain('"deepgram"');
    expect(readiness.userMessage).toContain("speech-to-text");
  });

  test("STT unsupported → not-ready", async () => {
    getConfig().services.stt.provider = "local-whisper";

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness.status).toBe("not-ready");
    if (readiness.status !== "not-ready") {
      throw new Error("expected not-ready");
    }
    expect(readiness.missing).toEqual([
      {
        kind: "stt",
        providerId: "local-whisper",
        reason: 'STT provider "local-whisper" does not support telephony',
      },
    ]);
    expect(readiness.userMessage).toContain('"local-whisper"');
  });

  test("TTS not-playable but a credentialed playable fallback exists → ready", async () => {
    getConfig().services.tts.provider = "local-piper";

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness).toEqual({ status: "ready" });
  });

  test("TTS not-playable with no fallback → not-ready with a tts entry naming the provider", async () => {
    delete keys[credentialKey("elevenlabs", "api_key")];

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness.status).toBe("not-ready");
    if (readiness.status !== "not-ready") {
      throw new Error("expected not-ready");
    }
    expect(readiness.missing).toEqual([
      {
        kind: "tts",
        providerId: "elevenlabs",
        reason:
          'TTS provider "elevenlabs" is missing credentials and no playable fallback provider is available',
      },
    ]);
    expect(readiness.userMessage).toContain('"elevenlabs"');
    expect(readiness.userMessage).toContain("text-to-speech");
  });

  test("fish-audio keyed but referenceId-less with no fallback → not-ready naming the reference ID", async () => {
    delete keys[credentialKey("elevenlabs", "api_key")];
    getConfig().services.tts.provider = "fish-audio";
    keys[credentialKey("fish-audio", "api_key")] = "key";

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness.status).toBe("not-ready");
    if (readiness.status !== "not-ready") {
      throw new Error("expected not-ready");
    }
    expect(readiness.missing).toEqual([
      {
        kind: "tts",
        providerId: "fish-audio",
        reason:
          'TTS provider "fish-audio" has no Fish Audio reference ID configured (services.tts.providers.fish-audio.referenceId) and no playable fallback provider is available',
      },
    ]);
    expect(readiness.userMessage).toContain("Fish Audio voice reference ID");
    expect(readiness.userMessage).toContain(
      "services.tts.providers.fish-audio.referenceId",
    );
  });

  test("fish-audio referenceId-less but a playable fallback exists → ready", async () => {
    getConfig().services.tts.provider = "fish-audio";
    keys[credentialKey("fish-audio", "api_key")] = "key";

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness).toEqual({ status: "ready" });
  });

  test("TTS unsupported-format with no fallback → not-ready with a tts entry", async () => {
    delete keys[credentialKey("elevenlabs", "api_key")];
    getConfig().services.tts.provider = "local-piper";

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness.status).toBe("not-ready");
    if (readiness.status !== "not-ready") {
      throw new Error("expected not-ready");
    }
    expect(readiness.missing).toEqual([
      {
        kind: "tts",
        providerId: "local-piper",
        reason:
          'TTS provider "local-piper" cannot produce media-stream-playable audio and no playable fallback provider is available',
      },
    ]);
    expect(readiness.userMessage).toContain('"local-piper"');
  });

  test("both STT and TTS missing → both entries, message names both providers", async () => {
    getConfig().services.stt.provider = "deepgram";
    delete keys[credentialKey("elevenlabs", "api_key")];

    const readiness = await resolveTelephonyCredentialReadiness();
    expect(readiness.status).toBe("not-ready");
    if (readiness.status !== "not-ready") {
      throw new Error("expected not-ready");
    }
    expect(readiness.missing.map((gap) => gap.kind)).toEqual(["stt", "tts"]);
    expect(readiness.userMessage).toContain('"deepgram"');
    expect(readiness.userMessage).toContain('"elevenlabs"');
    // Single sentence: suitable for both a tool error and a TwiML <Say>.
    expect(readiness.userMessage).not.toContain("\n");
    expect(readiness.userMessage.endsWith(".")).toBe(true);
  });
});
