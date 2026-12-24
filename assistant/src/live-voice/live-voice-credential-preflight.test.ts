import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { credentialKey } from "../security/credential-key.js";
import { setSecureKeyBackendForTesting } from "../security/secure-keys.js";
import { resolveLiveVoiceCredentialReadiness } from "./live-voice-credential-preflight.js";

let providerKeys: Record<string, string>;
let sttProvider: string;
let ttsProvider: string;
let ttsProviders: Record<string, unknown>;

function runReadiness(
  stt: Record<string, unknown> = { provider: sttProvider },
) {
  setConfig("services", {
    stt,
    tts: { provider: ttsProvider, providers: ttsProviders },
  });
  return resolveLiveVoiceCredentialReadiness();
}

afterEach(() => {
  setSecureKeyBackendForTesting(undefined);
});

beforeEach(() => {
  // Baseline: everything ready — a streaming STT transcriber resolves and
  // the streaming-capable fish-audio TTS provider has credentials plus a
  // configured voice reference ID.

  providerKeys = useMemorySecureKeys({
    [credentialKey("deepgram", "api_key")]: "test-key",
    [credentialKey("fish-audio", "api_key")]: "test-key",
  });
  sttProvider = "deepgram";
  ttsProvider = "fish-audio";
  ttsProviders = { "fish-audio": { referenceId: "ref-123" } };
});

function expectNotReady(
  readiness: Awaited<ReturnType<typeof resolveLiveVoiceCredentialReadiness>>,
) {
  expect(readiness.status).toBe("not-ready");
  if (readiness.status !== "not-ready") {
    throw new Error("expected not-ready");
  }
  return readiness;
}

describe("resolveLiveVoiceCredentialReadiness", () => {
  test("streaming STT + streaming TTS with credentials → ready", async () => {
    const readiness = await runReadiness();
    expect(readiness).toEqual({ status: "ready" });
  });

  test("STT credentials missing → not-ready with an stt entry naming the credential provider", async () => {
    delete providerKeys[credentialKey("deepgram", "api_key")];

    const readiness = expectNotReady(await runReadiness());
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

  test("a keyed Flux provider cannot transcribe an unsupported language", async () => {
    const readiness = expectNotReady(
      await runReadiness({
        provider: "deepgram",
        roles: { liveVoice: { provider: "deepgram", model: "flux" } },
        language: "ta",
      }),
    );
    expect(readiness.missing).toEqual([
      {
        kind: "stt",
        providerId: "deepgram-flux",
        reason:
          'STT provider "deepgram-flux" does not support streaming transcription',
      },
    ]);
    expect(readiness.userMessage).toContain("live transcription");
  });
  test("local Whisper needs local setup for live voice", async () => {
    sttProvider = "local-whisper";
    const readiness = expectNotReady(await runReadiness());
    expect(readiness.missing).toMatchObject([
      { kind: "stt", providerId: "local-whisper" },
    ]);
    expect(readiness.userMessage).toContain("local setup");
  });
  test("non-streaming TTS provider → not-ready with a tts entry naming the provider", async () => {
    ttsProvider = "local-piper";
    const readiness = expectNotReady(await runReadiness());
    expect(readiness.missing).toEqual([
      {
        kind: "tts",
        providerId: "local-piper",
        reason:
          'TTS provider "local-piper" does not support streaming synthesis',
      },
    ]);
    expect(readiness.userMessage).toContain('"local-piper"');
    expect(readiness.userMessage).toContain("streaming synthesis");
  });

  test("streaming TTS provider missing credentials → not-ready naming the missing key", async () => {
    delete providerKeys[credentialKey("fish-audio", "api_key")];

    const readiness = expectNotReady(await runReadiness());
    expect(readiness.missing).toEqual([
      {
        kind: "tts",
        providerId: "fish-audio",
        reason:
          'TTS provider "fish-audio" is missing credentials (Fish Audio API Key)',
      },
    ]);
    expect(readiness.userMessage).toContain('"fish-audio"');
    expect(readiness.userMessage).toContain("text-to-speech");
    expect(readiness.userMessage).toContain("Fish Audio API Key");
  });

  test("fish-audio keyed but referenceId-less → not-ready naming the reference ID", async () => {
    ttsProviders = {};

    const readiness = expectNotReady(await runReadiness());
    expect(readiness.missing).toEqual([
      {
        kind: "tts",
        providerId: "fish-audio",
        reason:
          'TTS provider "fish-audio" has no Fish Audio reference ID configured (services.tts.providers.fish-audio.referenceId)',
      },
    ]);
    expect(readiness.userMessage).toContain("Fish Audio voice reference ID");
    expect(readiness.userMessage).toContain(
      "services.tts.providers.fish-audio.referenceId",
    );
  });

  test("both STT and TTS missing → both entries, message names both providers", async () => {
    delete providerKeys[credentialKey("deepgram", "api_key")];
    delete providerKeys[credentialKey("fish-audio", "api_key")];

    const readiness = expectNotReady(await runReadiness());
    expect(readiness.missing.map((gap) => gap.kind)).toEqual(["stt", "tts"]);
    expect(readiness.userMessage).toContain('"deepgram"');
    expect(readiness.userMessage).toContain('"fish-audio"');
    // Single sentence: suitable for the client `error` frame.
    expect(readiness.userMessage).not.toContain("\n");
    expect(readiness.userMessage.endsWith(".")).toBe(true);
  });
});
