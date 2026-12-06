import assert from "node:assert/strict";
import { describe, expect, test } from "bun:test";

import {
  getProviderDefinition,
  listCatalogProviderIds,
  listCatalogProviders,
} from "./provider-catalog.js";

// ---------------------------------------------------------------------------
// Catalog invariants
// ---------------------------------------------------------------------------

describe("TTS provider catalog", () => {
  const entries = listCatalogProviders();
  const ids = listCatalogProviderIds();

  // -- Uniqueness -----------------------------------------------------------

  test("all provider IDs are unique", () => {
    const seen = new Set<string>();
    for (const entry of entries) {
      expect(seen.has(entry.id)).toBe(false);
      seen.add(entry.id);
    }
  });

  // -- Required fields ------------------------------------------------------

  test("every entry has a non-empty id", () => {
    for (const entry of entries) {
      expect(entry.id.length).toBeGreaterThan(0);
    }
  });

  test("every entry has a non-empty displayName", () => {
    for (const entry of entries) {
      expect(entry.displayName.length).toBeGreaterThan(0);
    }
  });

  test("every entry has a valid callMode", () => {
    const validModes = new Set(["native-twilio", "synthesized-play"]);
    for (const entry of entries) {
      expect(validModes.has(entry.callMode)).toBe(true);
    }
  });

  test("every entry has a capabilities object with supportedFormats", () => {
    for (const entry of entries) {
      expect(entry.capabilities).toBeDefined();
      expect(Array.isArray(entry.capabilities.supportedFormats)).toBe(true);
      expect(entry.capabilities.supportedFormats.length).toBeGreaterThan(0);
    }
  });

  test("every entry declares a valid mediaStreamPlayback output format", () => {
    const validFormats = new Set(["pcm", "none"]);
    for (const entry of entries) {
      expect(validFormats.has(entry.mediaStreamPlayback.outputFormat)).toBe(
        true,
      );
    }
  });

  test("every api-key entry has at least one secret requirement", () => {
    for (const entry of entries) {
      if (entry.setupMode === "cli") {
        // Keyless: the provider runs a local binary the user installs and
        // keeps no secret in the credential store.
        expect(entry.secretRequirements.length).toBe(0);
        continue;
      }
      expect(entry.secretRequirements.length).toBeGreaterThan(0);
    }
  });

  test("every secret requirement has non-empty fields", () => {
    for (const entry of entries) {
      for (const secret of entry.secretRequirements) {
        expect(secret.credentialStoreKey.length).toBeGreaterThan(0);
        expect(secret.displayName.length).toBeGreaterThan(0);
        expect(secret.setCommand.length).toBeGreaterThan(0);
      }
    }
  });

  // -- Lookup helpers -------------------------------------------------------

  test("listCatalogProviderIds returns IDs matching listCatalogProviders", () => {
    expect(ids).toEqual(entries.map((e) => e.id));
  });

  test("getProviderDefinition returns the correct entry for each known ID", () => {
    for (const entry of entries) {
      const resolved = getProviderDefinition(entry.id);
      expect<typeof entry>(resolved).toBe(entry);
    }
  });

  test("getProviderDefinition throws for unknown provider ID", () => {
    expect(() => getProviderDefinition("nonexistent-provider")).toThrow(
      /Unknown TTS provider "nonexistent-provider"/,
    );
  });

  test("getProviderDefinition error message includes known provider IDs", () => {
    try {
      getProviderDefinition("nonexistent-provider");
      throw new Error("Expected getProviderDefinition to throw");
    } catch (err) {
      assert(err instanceof Error);
      const msg = err.message;
      for (const id of ids) {
        expect(msg).toContain(id);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Provider-specific assertions
// ---------------------------------------------------------------------------

describe("ElevenLabs catalog entry", () => {
  const entry = getProviderDefinition("elevenlabs");

  test("uses native-twilio call mode", () => {
    expect(entry.callMode).toBe("native-twilio");
  });

  test("supports streaming", () => {
    expect(entry.capabilities.supportsStreaming).toBe(true);
  });

  test("supports mp3 and pcm formats", () => {
    expect(entry.capabilities.supportedFormats).toContain("mp3");
    expect(entry.capabilities.supportedFormats).toContain("pcm");
  });

  test("plays over media-stream via PCM output", () => {
    expect(entry.mediaStreamPlayback.outputFormat).toBe("pcm");
  });

  test("requires a credential stored under 'credential/elevenlabs/api_key'", () => {
    const apiKeySecret = entry.secretRequirements.find(
      (s) => s.credentialStoreKey === "credential/elevenlabs/api_key",
    );
    expect(apiKeySecret).toBeDefined();
    expect(apiKeySecret!.displayName).toContain("ElevenLabs");
  });
});

describe("Fish Audio catalog entry", () => {
  const entry = getProviderDefinition("fish-audio");

  test("uses synthesized-play call mode", () => {
    expect(entry.callMode).toBe("synthesized-play");
  });

  test("supports streaming", () => {
    expect(entry.capabilities.supportsStreaming).toBe(true);
  });

  test("supports mp3, wav, opus, and pcm formats", () => {
    expect(entry.capabilities.supportedFormats).toContain("mp3");
    expect(entry.capabilities.supportedFormats).toContain("wav");
    expect(entry.capabilities.supportedFormats).toContain("opus");
    expect(entry.capabilities.supportedFormats).toContain("pcm");
  });

  test("plays over media-stream via PCM output", () => {
    expect(entry.mediaStreamPlayback.outputFormat).toBe("pcm");
  });

  test("requires an API key stored under 'credential/fish-audio/api_key'", () => {
    const apiKeySecret = entry.secretRequirements.find(
      (s) => s.credentialStoreKey === "credential/fish-audio/api_key",
    );
    expect(apiKeySecret).toBeDefined();
    expect(apiKeySecret!.displayName).toContain("Fish Audio");
  });
});

describe("Deepgram catalog entry", () => {
  const entry = getProviderDefinition("deepgram");

  test("uses synthesized-play call mode", () => {
    expect(entry.callMode).toBe("synthesized-play");
  });

  test("supports streaming", () => {
    expect(entry.capabilities.supportsStreaming).toBe(true);
  });

  test("supports mp3, wav, opus, and pcm formats", () => {
    expect(entry.capabilities.supportedFormats).toContain("mp3");
    expect(entry.capabilities.supportedFormats).toContain("wav");
    expect(entry.capabilities.supportedFormats).toContain("opus");
    expect(entry.capabilities.supportedFormats).toContain("pcm");
  });

  test("plays over media-stream via PCM output", () => {
    expect(entry.mediaStreamPlayback.outputFormat).toBe("pcm");
  });

  test("requires an API key stored under 'credential/deepgram/api_key'", () => {
    const apiKeySecret = entry.secretRequirements.find(
      (s) => s.credentialStoreKey === "credential/deepgram/api_key",
    );
    expect(apiKeySecret).toBeDefined();
    expect(apiKeySecret!.displayName).toContain("Deepgram");
    expect(apiKeySecret!.setCommand).toContain("assistant keys set deepgram");
  });
});

describe("xAI catalog entry", () => {
  const entry = getProviderDefinition("xai");

  test("uses synthesized-play call mode", () => {
    expect(entry.callMode).toBe("synthesized-play");
  });

  test("supports streaming", () => {
    expect(entry.capabilities.supportsStreaming).toBe(true);
  });

  test("supports mp3, wav, and pcm formats", () => {
    expect(entry.capabilities.supportedFormats).toContain("mp3");
    expect(entry.capabilities.supportedFormats).toContain("wav");
    expect(entry.capabilities.supportedFormats).toContain("pcm");
  });

  test("plays over media-stream via PCM output", () => {
    expect(entry.mediaStreamPlayback.outputFormat).toBe("pcm");
  });

  test("requires an API key stored under 'credential/xai/api_key'", () => {
    const apiKeySecret = entry.secretRequirements.find(
      (s) => s.credentialStoreKey === "credential/xai/api_key",
    );
    expect(apiKeySecret).toBeDefined();
    expect(apiKeySecret!.displayName).toContain("xAI");
  });
});
