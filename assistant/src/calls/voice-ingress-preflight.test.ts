import { beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { useTestEnv } from "../__tests__/helpers/test-env.js";
import { credentialKey } from "../security/credential-key.js";
import { preflightVoiceIngress } from "./voice-ingress-preflight.js";

useTestEnv("IS_CLOUD", "DEEPGRAM_API_KEY");
const keys = useMemorySecureKeys();

describe("voice ingress preflight", () => {
  beforeEach(() => {
    setConfig("ingress", {
      enabled: true,
      publicBaseUrl: "https://example.com",
    });
    setConfig("services", {
      stt: { provider: "deepgram" },
      tts: { provider: "elevenlabs" },
    });
    keys[credentialKey("deepgram", "api_key")] = "test";
    keys[credentialKey("elevenlabs", "api_key")] = "test";
  });

  test("returns success immediately for platform-callback deployments", async () => {
    process.env.IS_CLOUD = "true";
    setConfig("ingress", { enabled: false });

    const result = await preflightVoiceIngress();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.publicBaseUrl).toBe("");
      expect(result.ingressConfig.ingress?.enabled).toBe(false);
    }
  });

  test("accepts public base URL for Twilio when configured", async () => {
    setConfig("ingress", {
      enabled: true,
      publicBaseUrl: "https://twilio.example.com/",
    });

    const result = await preflightVoiceIngress();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.publicBaseUrl).toBe("https://twilio.example.com");
      expect(result.ingressConfig.ingress?.publicBaseUrl).toBe(
        "https://twilio.example.com",
      );
    }
  });

  test("fails with the readiness user message when credentials are not ready", async () => {
    delete keys[credentialKey("deepgram", "api_key")];

    const result = await preflightVoiceIngress();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(503);
      expect(result.error).toContain('speech-to-text provider "deepgram"');
    }
  });

  test("credential readiness gates platform-callback deployments too", async () => {
    // The cloud short-circuit covers only the ingress-URL half — the
    // daemon still performs STT/TTS on platform deployments.
    process.env.IS_CLOUD = "true";
    setConfig("ingress", { enabled: false });
    delete keys[credentialKey("deepgram", "api_key")];

    const result = await preflightVoiceIngress();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('speech-to-text provider "deepgram"');
    }
  });
});
