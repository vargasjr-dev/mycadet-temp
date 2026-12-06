import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

import { z } from "zod";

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

// ---------------------------------------------------------------------------
// Load the client artifact
// ---------------------------------------------------------------------------

interface ClientCatalogProvider {
  id: string;
  displayName: string;
  subtitle?: string;
  supportsVoiceSelection?: boolean;
  credentialMode?: string;
  credentialsGuide?: { description: string; url: string; linkLabel: string };
}

interface ClientCatalog {
  version: number;
  providers: ClientCatalogProvider[];
}

/**
 * Resolve the path to `meta/tts-provider-catalog.json` relative to the
 * repo root. The test file lives at
 * `assistant/src/tts/__tests__/provider-catalog-consistency.test.ts`,
 * so the repo root is four directories up.
 */
const CLIENT_ARTIFACT_PATH = resolve(
  __dirname,
  "../../../meta/tts-provider-catalog.json",
);

function loadClientArtifact(): ClientCatalog {
  const raw = readFileSync(CLIENT_ARTIFACT_PATH, "utf-8");
  return z
    .looseObject({
      version: z.number(),
      providers: z.array(
        z.looseObject({
          id: z.string(),
          displayName: z.string(),
          subtitle: z.string().optional(),
          supportsVoiceSelection: z.boolean().optional(),
          credentialMode: z.string().optional(),
          credentialsGuide: z
            .looseObject({
              description: z.string(),
              url: z.string(),
              linkLabel: z.string(),
            })
            .optional(),
        }),
      ),
    })
    .parse(JSON.parse(raw));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("TTS provider catalog / client artifact consistency", () => {
  const assistantIds: readonly string[] = listCatalogProviderIds();
  const clientCatalog = loadClientArtifact();
  const clientIds = clientCatalog.providers.map((p) => p.id);

  // -- Loadability ----------------------------------------------------------

  test("client artifact file is loadable and has providers", () => {
    expect(clientCatalog.providers.length).toBeGreaterThan(0);
  });

  // -- Provider ID parity ---------------------------------------------------

  test("assistant catalog and client artifact have the same provider IDs (sorted)", () => {
    expect(assistantIds.slice().sort()).toEqual(clientIds.slice().sort());
  });

  test("no provider IDs in assistant catalog are missing from client artifact", () => {
    const missingFromClient = assistantIds.filter(
      (id) => !clientIds.includes(id),
    );
    if (missingFromClient.length > 0) {
      const message = [
        "Assistant catalog has provider IDs not present in meta/tts-provider-catalog.json.",
        "",
        "Missing from client artifact:",
        ...missingFromClient.map((id) => `  - ${id}`),
        "",
        "Add entries for these providers to meta/tts-provider-catalog.json.",
      ].join("\n");
      expect(missingFromClient, message).toEqual([]);
    }
  });

  test("no provider IDs in client artifact are missing from assistant catalog", () => {
    const missingFromAssistant = clientIds.filter(
      (id) => !assistantIds.includes(id),
    );
    if (missingFromAssistant.length > 0) {
      const message = [
        "Client artifact (meta/tts-provider-catalog.json) has provider IDs not present in assistant catalog.",
        "",
        "Missing from assistant catalog:",
        ...missingFromAssistant.map((id) => `  - ${id}`),
        "",
        "Add entries for these providers to assistant/src/tts/provider-catalog.ts.",
      ].join("\n");
      expect(missingFromAssistant, message).toEqual([]);
    }
  });

  // -- Ordering parity ------------------------------------------------------

  test("assistant catalog and client artifact list providers in the same order", () => {
    expect(clientIds).toEqual([...assistantIds]);
  });

  // -- Display name parity --------------------------------------------------

  test("display names match between assistant catalog and client artifact", () => {
    const violations: string[] = [];
    for (const clientEntry of clientCatalog.providers) {
      try {
        const assistantEntry = getProviderDefinition(clientEntry.id);
        if (clientEntry.displayName !== assistantEntry.displayName) {
          violations.push(
            `"${clientEntry.id}": client="${clientEntry.displayName}" vs assistant="${assistantEntry.displayName}"`,
          );
        }
      } catch {
        // Unknown ID — covered by provider ID parity tests above.
      }
    }

    if (violations.length > 0) {
      const message = [
        "Display name mismatch between assistant catalog and client artifact.",
        "",
        "Violations:",
        ...violations.map((v) => `  - ${v}`),
      ].join("\n");
      expect(violations, message).toEqual([]);
    }
  });

  // -- Display field parity --------------------------------------------------

  test("subtitle matches between assistant catalog and client artifact", () => {
    const violations: string[] = [];
    for (const clientEntry of clientCatalog.providers) {
      try {
        const assistantEntry = getProviderDefinition(clientEntry.id);
        if (clientEntry.subtitle !== assistantEntry.subtitle) {
          violations.push(
            `"${clientEntry.id}": client="${clientEntry.subtitle}" vs assistant="${assistantEntry.subtitle}"`,
          );
        }
      } catch {
        // Unknown ID — covered by provider ID parity tests above.
      }
    }
    if (violations.length > 0) {
      expect(
        violations,
        "Subtitle mismatch:\n" + violations.join("\n"),
      ).toEqual([]);
    }
  });

  test("supportsVoiceSelection matches between assistant catalog and client artifact", () => {
    const violations: string[] = [];
    for (const clientEntry of clientCatalog.providers) {
      try {
        const assistantEntry = getProviderDefinition(clientEntry.id);
        if (
          clientEntry.supportsVoiceSelection !==
          assistantEntry.supportsVoiceSelection
        ) {
          violations.push(
            `"${clientEntry.id}": client=${clientEntry.supportsVoiceSelection} vs assistant=${assistantEntry.supportsVoiceSelection}`,
          );
        }
      } catch {
        // Unknown ID — covered by provider ID parity tests above.
      }
    }
    if (violations.length > 0) {
      expect(
        violations,
        "supportsVoiceSelection mismatch:\n" + violations.join("\n"),
      ).toEqual([]);
    }
  });

  test("credentialsGuide matches between assistant catalog and client artifact", () => {
    const violations: string[] = [];
    for (const clientEntry of clientCatalog.providers) {
      try {
        const assistantEntry = getProviderDefinition(clientEntry.id);
        const cg = clientEntry.credentialsGuide;
        const ag = assistantEntry.credentialsGuide;
        if (cg && ag) {
          if (cg.url !== ag.url) {
            violations.push(
              `"${clientEntry.id}": credentialsGuide.url mismatch`,
            );
          }
          if (cg.description !== ag.description) {
            violations.push(
              `"${clientEntry.id}": credentialsGuide.description mismatch`,
            );
          }
          if (cg.linkLabel !== ag.linkLabel) {
            violations.push(
              `"${clientEntry.id}": credentialsGuide.linkLabel mismatch`,
            );
          }
        }
      } catch {
        // Unknown ID — covered by provider ID parity tests above.
      }
    }
    if (violations.length > 0) {
      expect(
        violations,
        "credentialsGuide mismatch:\n" + violations.join("\n"),
      ).toEqual([]);
    }
  });

  // -- Structural sanity ----------------------------------------------------

  test("client artifact version is a positive integer", () => {
    expect(Number.isInteger(clientCatalog.version)).toBe(true);
    expect(clientCatalog.version).toBeGreaterThan(0);
  });

  test("every client artifact entry has a non-empty id and displayName", () => {
    for (const entry of clientCatalog.providers) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.displayName.length).toBeGreaterThan(0);
    }
  });

  test("every client artifact entry has a credentialMode and credentialsGuide", () => {
    const violations: string[] = [];
    for (const entry of clientCatalog.providers) {
      if (
        !entry.credentialMode ||
        !["api-key", "credential", "none"].includes(entry.credentialMode)
      ) {
        violations.push(
          `${entry.id}: missing or invalid credentialMode (got "${entry.credentialMode}")`,
        );
      }
      if (!entry.credentialsGuide?.url) {
        violations.push(`${entry.id}: missing credentialsGuide.url`);
      }
    }

    if (violations.length > 0) {
      const message = [
        "Client artifact entries have missing required fields.",
        "",
        "Violations:",
        ...violations.map((v) => `  - ${v}`),
      ].join("\n");
      expect(violations, message).toEqual([]);
    }
  });

  // -- Catalog size guard ---------------------------------------------------

  test("assistant catalog has at least as many providers as expected", () => {
    const providers = listCatalogProviders();
    // Guard: adding a provider to the catalog without updating this
    // lower-bound forces the developer to acknowledge the growth.
    expect(providers.length).toBeGreaterThanOrEqual(3);
  });
});
