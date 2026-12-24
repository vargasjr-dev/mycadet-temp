import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import { mockHttp } from "../__tests__/requests-mock.js";
import { batchBoundaryGapReason } from "../providers/speech-to-text/provider-catalog.js";
import {
  createDaemonBatchTranscriber,
  normalizeSttError,
} from "./daemon-batch-transcriber.js";
import { SttError } from "./types.js";

function deepgramOptions() {
  const calls = mockHttp()
    .calls()
    .filter((c) => c.url.includes("api.deepgram.com"));
  expect(calls).toHaveLength(1);
  return Object.fromEntries(new URL(calls[0]!.url).searchParams);
}
function xaiLanguage() {
  const calls = mockHttp()
    .calls()
    .filter((c) => c.url.includes("api.x.ai"));
  expect(calls).toHaveLength(1);
  const body = calls[0]!.body;
  assert(body instanceof FormData);
  return body.get("language");
}
describe("createDaemonBatchTranscriber", () => {
  beforeEach(() => {
    const http = mockHttp();
    http.on("api.openai.com", () =>
      Response.json({ text: "Hello from Whisper" }),
    );
    http.on("api.deepgram.com", () =>
      Response.json({
        results: {
          channels: [{ alternatives: [{ transcript: "Hello from Deepgram" }] }],
        },
      }),
    );
    http.on("api.x.ai", () => Response.json({ text: "Hello from xAI" }));
    http.on("generativelanguage.googleapis.com", () =>
      Response.json({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "Hello from Gemini" }] },
          },
        ],
      }),
    );
  });
  // Credential resolution
  // -------------------------------------------------------------------------

  test("returns null when no API key is provided", () => {
    expect(createDaemonBatchTranscriber(null, "openai-whisper")).toBeNull();
    expect(
      createDaemonBatchTranscriber(undefined, "openai-whisper"),
    ).toBeNull();
  });

  test("returns a BatchTranscriber when API key is present", () => {
    const transcriber = createDaemonBatchTranscriber(
      "sk-test-key",
      "openai-whisper",
    );
    expect(transcriber).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // Provider identity — Whisper
  // -------------------------------------------------------------------------

  test("reports providerId as openai-whisper when created with openai-whisper", () => {
    const transcriber = createDaemonBatchTranscriber(
      "sk-test-key",
      "openai-whisper",
    );
    expect(transcriber!.providerId).toBe("openai-whisper");
  });

  test("reports boundaryId as daemon-batch", () => {
    const transcriber = createDaemonBatchTranscriber(
      "sk-test-key",
      "openai-whisper",
    );
    expect(transcriber!.boundaryId).toBe("daemon-batch");
  });

  // -------------------------------------------------------------------------
  // Successful transcription — Whisper
  // -------------------------------------------------------------------------

  test("delegates transcription to the Whisper provider", async () => {
    const transcriber = createDaemonBatchTranscriber(
      "sk-test-key",
      "openai-whisper",
    );
    const result = await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(result).toEqual({ text: "Hello from Whisper" });
  });

  // -------------------------------------------------------------------------
  // Error propagation — raw provider errors pass through unchanged so that
  // legacy callers (e.g. transcribe-audio.ts) can still detect AbortError.
  // -------------------------------------------------------------------------

  test("propagates AbortError unchanged", async () => {
    const original = new DOMException(
      "The operation was aborted",
      "AbortError",
    );
    mockHttp().on("api.openai.com", () => {
      throw original;
    });

    const transcriber = createDaemonBatchTranscriber(
      "sk-test-key",
      "openai-whisper",
    );

    try {
      await transcriber!.transcribe({
        audio: Buffer.from("audio"),
        mimeType: "audio/wav",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBe(original);
      expect(err).toMatchObject({ name: "AbortError" });
    }
  });

  test("propagates generic errors unchanged", async () => {
    const original = new Error("Something went wrong");
    mockHttp().on("api.openai.com", () => {
      throw original;
    });

    const transcriber = createDaemonBatchTranscriber(
      "sk-test-key",
      "openai-whisper",
    );

    try {
      await transcriber!.transcribe({
        audio: Buffer.from("audio"),
        mimeType: "audio/wav",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBe(original);
    }
  });

  // -------------------------------------------------------------------------
  // Provider identity — Deepgram
  // -------------------------------------------------------------------------

  test("reports providerId as deepgram when created with deepgram", () => {
    const transcriber = createDaemonBatchTranscriber("dg-test-key", "deepgram");
    expect(transcriber).not.toBeNull();
    expect(transcriber!.providerId).toBe("deepgram");
  });

  test("reports boundaryId as daemon-batch for deepgram", () => {
    const transcriber = createDaemonBatchTranscriber("dg-test-key", "deepgram");
    expect(transcriber!.boundaryId).toBe("daemon-batch");
  });

  // -------------------------------------------------------------------------
  // Successful transcription — Deepgram
  // -------------------------------------------------------------------------

  test("delegates transcription to the Deepgram provider", async () => {
    const transcriber = createDaemonBatchTranscriber("dg-test-key", "deepgram");
    const result = await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(result).toEqual({ text: "Hello from Deepgram" });
  });

  // -------------------------------------------------------------------------
  // Error propagation — Deepgram
  // -------------------------------------------------------------------------

  test("propagates Deepgram errors unchanged", async () => {
    const original = new Error("Deepgram API error (401): Invalid credentials");
    mockHttp().on("api.deepgram.com", () => {
      throw original;
    });

    const transcriber = createDaemonBatchTranscriber("dg-test-key", "deepgram");

    try {
      await transcriber!.transcribe({
        audio: Buffer.from("audio"),
        mimeType: "audio/wav",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBe(original);
    }
  });

  // -------------------------------------------------------------------------
  // Language forwarding - Deepgram
  // -------------------------------------------------------------------------

  test("forwards the configured language to the Deepgram provider", async () => {
    const transcriber = createDaemonBatchTranscriber(
      "dg-test-key",
      "deepgram",
      "hi",
    );
    await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(deepgramOptions()).toMatchObject({
      language: "hi",
      // Any configured language pins nova-3, the model the roster is
      // verified for; the provider default (nova-2) covers only a subset.
      model: "nova-3",
    });
  });

  test("pins nova-3 on the Deepgram provider when language is 'multi'", async () => {
    // multi is a nova-3-only code-switching feature; the provider's default
    // model (nova-2) rejects it.
    const transcriber = createDaemonBatchTranscriber(
      "dg-test-key",
      "deepgram",
      "multi",
    );
    await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(deepgramOptions()).toMatchObject({
      language: "multi",
      model: "nova-3",
    });
  });

  test("keeps the default Deepgram model and omits language when no language is configured", async () => {
    const transcriber = createDaemonBatchTranscriber("dg-test-key", "deepgram");
    await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(deepgramOptions()).not.toHaveProperty("language");
    expect(deepgramOptions().model).toBe("nova-2");
  });

  // -------------------------------------------------------------------------
  // Null on missing key — Deepgram
  // -------------------------------------------------------------------------

  test("returns null for deepgram when no API key is provided", () => {
    expect(createDaemonBatchTranscriber(null, "deepgram")).toBeNull();
    expect(createDaemonBatchTranscriber(undefined, "deepgram")).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Provider identity — Google Gemini
  // -------------------------------------------------------------------------

  test("reports providerId as google-gemini when created with google-gemini", () => {
    const transcriber = createDaemonBatchTranscriber(
      "gemini-test-key",
      "google-gemini",
    );
    expect(transcriber).not.toBeNull();
    expect(transcriber!.providerId).toBe("google-gemini");
  });

  test("reports boundaryId as daemon-batch for google-gemini", () => {
    const transcriber = createDaemonBatchTranscriber(
      "gemini-test-key",
      "google-gemini",
    );
    expect(transcriber!.boundaryId).toBe("daemon-batch");
  });

  // -------------------------------------------------------------------------
  // Successful transcription — Google Gemini
  // -------------------------------------------------------------------------

  test("delegates transcription to the Google Gemini provider", async () => {
    const transcriber = createDaemonBatchTranscriber(
      "gemini-test-key",
      "google-gemini",
    );
    const result = await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(result).toEqual({ text: "Hello from Gemini" });
  });

  // -------------------------------------------------------------------------
  // Error propagation — Google Gemini
  // -------------------------------------------------------------------------

  test("surfaces a Gemini credential rejection", async () => {
    mockHttp().on("generativelanguage.googleapis.com", () =>
      Response.json(
        {
          error: {
            message: "Invalid credentials",
            code: 401,
            status: "UNAUTHENTICATED",
          },
        },
        { status: 401 },
      ),
    );
    const transcriber = createDaemonBatchTranscriber(
      "gemini-test-key",
      "google-gemini",
    );
    await expect(
      transcriber!.transcribe({
        audio: Buffer.from("audio"),
        mimeType: "audio/wav",
      }),
    ).rejects.toThrow(/401|Invalid credentials/);
  });

  // -------------------------------------------------------------------------
  // Null on missing key — Google Gemini
  // -------------------------------------------------------------------------

  test("returns null for google-gemini when no API key is provided", () => {
    expect(createDaemonBatchTranscriber(null, "google-gemini")).toBeNull();
    expect(createDaemonBatchTranscriber(undefined, "google-gemini")).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Provider identity — xAI
  // -------------------------------------------------------------------------

  test("reports providerId as xai when created with xai", () => {
    const transcriber = createDaemonBatchTranscriber("xai-test-key", "xai");
    expect(transcriber).not.toBeNull();
    expect(transcriber!.providerId).toBe("xai");
  });

  test("reports boundaryId as daemon-batch for xai", () => {
    const transcriber = createDaemonBatchTranscriber("xai-test-key", "xai");
    expect(transcriber!.boundaryId).toBe("daemon-batch");
  });

  // -------------------------------------------------------------------------
  // Successful transcription — xAI
  // -------------------------------------------------------------------------

  test("delegates transcription to the xAI provider", async () => {
    const transcriber = createDaemonBatchTranscriber("xai-test-key", "xai");
    const result = await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(result).toEqual({ text: "Hello from xAI" });
  });

  // -------------------------------------------------------------------------
  // Error propagation — xAI
  // -------------------------------------------------------------------------

  test("propagates xAI errors unchanged", async () => {
    const original = new Error("xAI API error (401): Invalid credentials");
    mockHttp().on("api.x.ai", () => {
      throw original;
    });

    const transcriber = createDaemonBatchTranscriber("xai-test-key", "xai");

    try {
      await transcriber!.transcribe({
        audio: Buffer.from("audio"),
        mimeType: "audio/wav",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBe(original);
    }
  });

  // -------------------------------------------------------------------------
  // Language forwarding - xAI
  // -------------------------------------------------------------------------

  test("forwards the configured language to the xAI provider", async () => {
    const transcriber = createDaemonBatchTranscriber(
      "xai-test-key",
      "xai",
      "hi",
    );
    await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(xaiLanguage()).toBe("hi");
  });

  test("never passes 'multi' to the xAI provider (a Deepgram-specific value, not a language code)", async () => {
    const transcriber = createDaemonBatchTranscriber(
      "xai-test-key",
      "xai",
      "multi",
    );
    await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(xaiLanguage()).toBeNull();
  });

  test("passes no language to the xAI provider when none is configured", async () => {
    const transcriber = createDaemonBatchTranscriber("xai-test-key", "xai");
    await transcriber!.transcribe({
      audio: Buffer.from("fake-audio"),
      mimeType: "audio/ogg",
    });

    expect(xaiLanguage()).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Null on missing key — xAI
  // -------------------------------------------------------------------------

  test("returns null for xai when no API key is provided", () => {
    expect(createDaemonBatchTranscriber(null, "xai")).toBeNull();
    expect(createDaemonBatchTranscriber(undefined, "xai")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// normalizeSttError — callers use this explicitly when they need categories
// ---------------------------------------------------------------------------

describe("normalizeSttError", () => {
  test("normalizes AbortError to timeout category", () => {
    const err = new DOMException("The operation was aborted", "AbortError");
    const result = normalizeSttError(err);
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("timeout");
  });

  test("normalizes 401 errors to auth category", () => {
    const result = normalizeSttError(
      new Error("Whisper API error (401): Unauthorized"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("auth");
  });

  test("normalizes 403 errors to auth category", () => {
    const result = normalizeSttError(
      new Error("Whisper API error (403): Forbidden"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("auth");
  });

  test("normalizes 429 errors to rate-limit category", () => {
    const result = normalizeSttError(
      new Error("Whisper API error (429): Too Many Requests"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("rate-limit");
  });

  test("normalizes rate limit text to rate-limit category", () => {
    const result = normalizeSttError(
      new Error("Request rate-limited by provider"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("rate-limit");
  });

  test("normalizes 400 audio errors to invalid-audio category", () => {
    const result = normalizeSttError(
      new Error("Whisper API error (400): Invalid audio format"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("invalid-audio");
  });

  test("normalizes unknown errors to provider-error category", () => {
    const result = normalizeSttError(new Error("Something went wrong"));
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("provider-error");
  });

  test("passes through SttError instances without re-wrapping", () => {
    const original = new SttError("auth", "Custom auth failure");
    const result = normalizeSttError(original);
    expect(result).toBe(original);
    expect(result.category).toBe("auth");
  });

  // Deepgram error normalization (same categories apply)

  test("normalizes Deepgram 401 errors to auth category", () => {
    const result = normalizeSttError(
      new Error("Deepgram API error (401): Invalid credentials"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("auth");
  });

  test("normalizes Deepgram 429 errors to rate-limit category", () => {
    const result = normalizeSttError(
      new Error("Deepgram API error (429): Rate limited"),
    );
    expect(result).toBeInstanceOf(SttError);
    expect(result.category).toBe("rate-limit");
  });
});

test("still returns null for key-based providers without a key", () => {
  expect(createDaemonBatchTranscriber(null, "deepgram")).toBeNull();
});

describe("deepgram-flux factory case", () => {
  // The copy itself is pinned in provider-catalog.test.ts; what matters here
  // is that the factory speaks with the catalog's voice rather than its own.
  test("throws the catalog's streaming-only reason", () => {
    expect(() =>
      createDaemonBatchTranscriber("dg-test-key", "deepgram-flux"),
    ).toThrow(batchBoundaryGapReason("deepgram-flux"));
  });

  test("marks the error user-facing so friendly copy does not overwrite it", () => {
    try {
      createDaemonBatchTranscriber("dg-test-key", "deepgram-flux");
      throw new Error("expected the factory to throw");
    } catch (err) {
      assert(err instanceof SttError, "Expected SttError");
      expect(err.category).toBe("provider-error");
      expect(err.userFacing).toBe(true);
    }
  });
});
