import { beforeEach, describe, expect, mock, test } from "bun:test";

import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { credentialKey } from "../security/credential-key.js";

// The REAL secure-keys module pinned to a live memory backend; tests seed
// the credential key for whichever provider they exercise.
const secureKeys = useMemorySecureKeyMap();

// ---------------------------------------------------------------------------
// Module mocks — must appear before importing the module under test
// ---------------------------------------------------------------------------

let mockCloudBaseUrl = "";
let mockAssistantApiKey = "";

mock.module("../providers/cloud-proxy/context.js", () => ({
  resolveCloudProxyContext: async () => ({
    enabled: !!mockCloudBaseUrl && !!mockAssistantApiKey,
    cloudBaseUrl: mockCloudBaseUrl,
    assistantApiKey: mockAssistantApiKey,
  }),
}));

// Import after mocks
import {
  resolveImageGenCredentials,
  resolveImageGenRouting,
} from "./image-credentials.js";

describe("resolveImageGenCredentials", () => {
  beforeEach(() => {
    secureKeys.clear(); // no provider keys configured
    mockCloudBaseUrl = "";
    mockAssistantApiKey = "";
  });

  describe("managed mode", () => {
    test("returns cloud-proxy credentials when context is enabled", async () => {
      mockCloudBaseUrl = "https://platform.example.com";
      mockAssistantApiKey = "sk-assistant-key";

      const result = await resolveImageGenCredentials({
        provider: "gemini",
        managed: true,
      });

      expect(result.errorHint).toBeUndefined();
      expect(result.credentials).toEqual({
        type: "cloud-proxy",
        assistantApiKey: "sk-assistant-key",
        baseUrl: "https://platform.example.com/v1/runtime-proxy/gemini",
      });
    });

    test("returns errorHint mentioning 'log in to Cadet' when platform URL is missing", async () => {
      mockCloudBaseUrl = "";
      mockAssistantApiKey = "sk-assistant-key";

      const result = await resolveImageGenCredentials({
        provider: "gemini",
        managed: true,
      });

      expect(result.credentials).toBeUndefined();
      expect(result.errorHint).toBeDefined();
      expect(result.errorHint).toContain("log in to Cadet");
    });

    test("returns errorHint when assistant API key is empty (TOCTOU-safe)", async () => {
      mockCloudBaseUrl = "https://platform.example.com";
      mockAssistantApiKey = "";

      const result = await resolveImageGenCredentials({
        provider: "gemini",
        managed: true,
      });

      expect(result.credentials).toBeUndefined();
      expect(result.errorHint).toBeDefined();
      expect(result.errorHint).toContain("log in to Cadet");
    });
  });

  describe("your-own mode", () => {
    test("returns direct credentials for gemini when key is present", async () => {
      secureKeys.set(credentialKey("gemini", "api_key"), "gemini-api-key");

      const result = await resolveImageGenCredentials({
        provider: "gemini",
        managed: false,
      });

      expect(result.errorHint).toBeUndefined();
      expect(result.credentials).toEqual({
        type: "direct",
        apiKey: "gemini-api-key",
      });
    });

    test("returns errorHint mentioning 'Gemini API key' when no key is set", async () => {
      secureKeys.clear(); // no provider keys configured

      const result = await resolveImageGenCredentials({
        provider: "gemini",
        managed: false,
      });

      expect(result.credentials).toBeUndefined();
      expect(result.errorHint).toBeDefined();
      expect(result.errorHint).toContain("Gemini API key");
    });

    test("returns direct credentials for openai when key is present", async () => {
      secureKeys.set(credentialKey("openai", "api_key"), "openai-api-key");

      const result = await resolveImageGenCredentials({
        provider: "openai",
        managed: false,
      });

      expect(result.errorHint).toBeUndefined();
      expect(result.credentials).toEqual({
        type: "direct",
        apiKey: "openai-api-key",
      });
    });

    test("returns errorHint mentioning 'OpenAI API key' when no key is set", async () => {
      secureKeys.clear(); // no provider keys configured

      const result = await resolveImageGenCredentials({
        provider: "openai",
        managed: false,
      });

      expect(result.credentials).toBeUndefined();
      expect(result.errorHint).toBeDefined();
      expect(result.errorHint).toContain("OpenAI API key");
    });

    test("returns direct credentials for openrouter when key is present", async () => {
      secureKeys.set(
        credentialKey("openrouter", "api_key"),
        "openrouter-api-key",
      );

      const result = await resolveImageGenCredentials({
        provider: "openrouter",
        managed: false,
      });

      expect(result.errorHint).toBeUndefined();
      expect(result.credentials).toEqual({
        type: "direct",
        apiKey: "openrouter-api-key",
      });
    });

    test("returns errorHint mentioning 'OpenRouter API key' when no key is set", async () => {
      secureKeys.clear(); // no provider keys configured

      const result = await resolveImageGenCredentials({
        provider: "openrouter",
        managed: false,
      });

      expect(result.credentials).toBeUndefined();
      expect(result.errorHint).toBeDefined();
      expect(result.errorHint).toContain("OpenRouter API key");
    });
  });
});

describe("resolveImageGenCredentials — local", () => {
  beforeEach(() => {
    secureKeys.clear();
  });

  test("local credentials come from the configured apiBase; key optional", async () => {
    setConfig("services", {
      "image-generation": {
        provider: "local",
        model: "server default",
        apiBase: "http://127.0.0.1:7860",
      },
    });

    const result = await resolveImageGenCredentials({
      provider: "local",
      managed: false,
    });

    expect(result.errorHint).toBeUndefined();
    expect(result.credentials).toEqual({
      type: "local",
      baseUrl: "http://127.0.0.1:7860",
      apiKey: undefined,
    });
  });

  test("a stored local credential rides along as the basic-auth pair", async () => {
    setConfig("services", {
      "image-generation": {
        provider: "local",
        model: "server default",
        apiBase: "http://127.0.0.1:7860",
      },
    });
    secureKeys.set(credentialKey("local", "api_key"), "user:pass");

    const result = await resolveImageGenCredentials({
      provider: "local",
      managed: false,
    });

    expect(result.credentials).toEqual({
      type: "local",
      baseUrl: "http://127.0.0.1:7860",
      apiKey: "user:pass",
    });
  });

  test("a missing apiBase is a configuration hint, not a key error", async () => {
    // setConfig composes by read-modify-write, so the apiBase-less case must
    // seed the whole services key rather than rely on absence.
    setConfig("services", {
      "image-generation": { provider: "local", model: "server default" },
    });

    const result = await resolveImageGenCredentials({
      provider: "local",
      managed: false,
    });

    expect(result.credentials).toBeUndefined();
    expect(result.errorHint).toContain("No local image server configured");
  });
});

describe("resolveImageGenRouting", () => {
  test("provider cadet is managed with a gemini backend for gemini models", () => {
    expect(
      resolveImageGenRouting({
        provider: "cadet",
        model: "gemini-3.1-flash-image-preview",
      }),
    ).toEqual({ backendProvider: "gemini", managed: true });
  });

  test("provider cadet derives an openai backend from a gpt model", () => {
    expect(
      resolveImageGenRouting({ provider: "cadet", model: "gpt-image-2" }),
    ).toEqual({ backendProvider: "openai", managed: true });
  });

  test("a model override wins over the stored model under cadet", () => {
    expect(
      resolveImageGenRouting(
        { provider: "cadet", model: "gemini-3.1-flash-image-preview" },
        "gpt-image-2",
      ),
    ).toEqual({ backendProvider: "openai", managed: true });
  });

  test("BYOK providers keep the override re-routing without managed", () => {
    expect(
      resolveImageGenRouting(
        { provider: "gemini", model: "gemini-3.1-flash-image-preview" },
        "gpt-image-2",
      ),
    ).toEqual({ backendProvider: "openai", managed: false });
  });

  test("local keeps ownership even under a cloud-shaped model override", () => {
    expect(
      resolveImageGenRouting(
        { provider: "local", model: "server default" },
        "gpt-image-2",
      ),
    ).toEqual({ backendProvider: "local", managed: false });
  });

  test("OpenRouter keeps ownership for google/ and openai/ slugs", () => {
    expect(
      resolveImageGenRouting({
        provider: "openrouter",
        model: "google/gemini-3.1-flash-image-preview",
      }),
    ).toEqual({ backendProvider: "openrouter", managed: false });
    expect(
      resolveImageGenRouting(
        {
          provider: "openrouter",
          model: "google/gemini-3.1-flash-image-preview",
        },
        "openai/gpt-image-2",
      ),
    ).toEqual({ backendProvider: "openrouter", managed: false });
    expect(
      resolveImageGenRouting(
        {
          provider: "openrouter",
          model: "google/gemini-3.1-flash-image-preview",
        },
        "gpt-image-2",
      ),
    ).toEqual({ backendProvider: "openrouter", managed: false });
  });

  test("cadet with an unavailable platform is a hard error, not a BYOK fallback", async () => {
    // Billing rule: an explicit cadet choice never silently spends a stored
    // provider key.
    secureKeys.set(
      credentialKey("gemini", "api_key"),
      "gemini-key-should-not-be-used",
    );
    mockCloudBaseUrl = "";

    const routing = resolveImageGenRouting({
      provider: "cadet",
      model: "gemini-3.1-flash-image-preview",
    });
    const result = await resolveImageGenCredentials({
      provider: routing.backendProvider,
      managed: routing.managed,
    });

    expect(result.credentials).toBeUndefined();
    expect(result.errorHint).toContain("Cloud proxy is not available");
  });
});
