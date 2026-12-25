import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useMemorySecureKeyMap } from "../../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../../__tests__/requests-mock.js";
import { getDb } from "../../../persistence/db-connection.js";
import { initializeDb } from "../../../persistence/db-init.js";
import { attachments } from "../../../persistence/schema/conversations.js";
import { credentialKey } from "../../../security/credential-key.js";
await initializeDb();
const keys = useMemorySecureKeyMap();
let replies: string[] = [];
let status = 200;
let calls = 0;
let aborted = false;
const { tryTranscribeAudioAttachments } = await import("./transcribe-audio.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAudioAttachment(
  id: string,
  mimeType = "audio/ogg",
  dataBase64 = Buffer.from("fake-audio-data").toString("base64"),
) {
  return {
    id,
    mimeType,
    dataBase64,
    originalFilename: `voice-${id}.ogg`,
    sizeBytes: Buffer.from(dataBase64, "base64").length,
    kind: "document" as const,
    thumbnailBase64: null,
    createdAt: Date.now(),
  };
}

function makeDocumentAttachment(id: string) {
  return {
    id,
    mimeType: "application/pdf",
    dataBase64: Buffer.from("fake-pdf").toString("base64"),
    originalFilename: `doc-${id}.pdf`,
    sizeBytes: 8,
    kind: "document" as const,
    thumbnailBase64: null,
    createdAt: Date.now(),
  };
}

function makeImageAttachment(id: string) {
  return {
    id,
    mimeType: "image/png",
    dataBase64: Buffer.from("fake-image").toString("base64"),
    originalFilename: `photo-${id}.png`,
    sizeBytes: 10,
    kind: "image" as const,
    thumbnailBase64: null,
    createdAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("tryTranscribeAudioAttachments", () => {
  beforeEach(() => {
    keys.clear();
    keys.set(credentialKey("openai", "api_key"), "test-key");
    setConfig("services", { stt: { provider: "openai-whisper" } });
    status = 200;
    calls = 0;
    aborted = false;
    replies = [];
    mockHttp().on(/openai.com|deepgram.com/, () => {
      calls++;
      if (aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (status !== 200) {
        return Response.json(
          {
            error: status === 401 ? "INVALID_AUTH" : "API rate limit exceeded",
          },
          { status },
        );
      }
      return { text: replies.shift() };
    });
  });

  afterEach(() => {
    getDb().delete(attachments).run();
  });

  test("audio attachment is transcribed and returns transcribed result", async () => {
    const audio = makeAudioAttachment("a1");
    getDb().insert(attachments).values([audio]).run();
    replies = ["Hello, how are you?"];

    const result = await tryTranscribeAudioAttachments(["a1"]);

    expect(result).toEqual({
      status: "transcribed",
      text: "Hello, how are you?",
    });
  });

  test("non-audio attachments return no_audio", async () => {
    const doc = makeDocumentAttachment("d1");
    const img = makeImageAttachment("i1");
    getDb().insert(attachments).values([doc, img]).run();

    const result = await tryTranscribeAudioAttachments(["d1", "i1"]);

    expect(result).toEqual({ status: "no_audio" });
  });

  test("no provider returns no_provider with service-agnostic reason", async () => {
    const audio = makeAudioAttachment("a1");
    getDb().insert(attachments).values([audio]).run();
    keys.clear();

    const result = await tryTranscribeAudioAttachments(["a1"]);

    expect(result.status).toBe("no_provider");
    const reason = z.looseObject({ reason: z.string() }).parse(result).reason;
    expect(reason).toContain("speech-to-text");
    expect(reason).toContain("voice message transcription");
    expect(reason).not.toContain("OpenAI");
  });

  test("API failure returns a friendly, non-raw reason naming the provider", async () => {
    const audio = makeAudioAttachment("a1");
    getDb().insert(attachments).values([audio]).run();
    status = 429;

    const result = await tryTranscribeAudioAttachments(["a1"]);

    expect(result.status).toBe("error");
    const reason = z.looseObject({ reason: z.string() }).parse(result).reason;
    // Friendly copy replaces the raw provider string.
    expect(reason).not.toContain("API rate limit exceeded");
    expect(reason).toContain("OpenAI Whisper");
  });

  test("auth failure returns a friendly, JSON-free reason that names the API key", async () => {
    const audio = makeAudioAttachment("a1");
    getDb().insert(attachments).values([audio]).run();
    status = 401;
    keys.set(credentialKey("deepgram", "api_key"), "fake");
    setConfig("services", { stt: { provider: "deepgram" } });

    const result = await tryTranscribeAudioAttachments(["a1"]);

    expect(result.status).toBe("error");
    const reason = z.looseObject({ reason: z.string() }).parse(result).reason;
    expect(reason).not.toContain("{");
    expect(reason).not.toContain("INVALID_AUTH");
    expect(reason).toContain("API key");
    expect(reason).toContain("Deepgram");
  });

  test("a provider abort occurs and returns error without blocking", async () => {
    const audio = makeAudioAttachment("a1");
    getDb().insert(attachments).values([audio]).run();
    aborted = true;

    const result = await tryTranscribeAudioAttachments(["a1"]);

    expect(result.status).toBe("error");
    expect(
      z.looseObject({ reason: z.string() }).parse(result).reason,
    ).toContain("Transcription timed out");
  });

  test("multiple audio attachments are transcribed and concatenated", async () => {
    const a1 = makeAudioAttachment("a1");
    const a2 = makeAudioAttachment("a2", "audio/mpeg");
    getDb().insert(attachments).values([a1, a2]).run();

    replies = ["First message", "Second message"];

    const result = await tryTranscribeAudioAttachments(["a1", "a2"]);

    expect(result).toEqual({
      status: "transcribed",
      text: "First message\n\nSecond message",
    });
    expect(calls).toBe(2);
  });

  test("mixed audio and non-audio attachments: only audio is transcribed", async () => {
    const audio = makeAudioAttachment("a1");
    const doc = makeDocumentAttachment("d1");
    getDb().insert(attachments).values([audio, doc]).run();

    replies = ["Voice transcription"];

    const result = await tryTranscribeAudioAttachments(["a1", "d1"]);

    expect(result).toEqual({
      status: "transcribed",
      text: "Voice transcription",
    });
    expect(calls).toBe(1);
  });

  test("empty attachment IDs returns no_audio", async () => {
    const result = await tryTranscribeAudioAttachments([]);

    expect(result).toEqual({ status: "no_audio" });
  });

  test("attachment with empty transcription returns no_audio", async () => {
    const audio = makeAudioAttachment("a1");
    getDb().insert(attachments).values([audio]).run();
    replies = ["   "];

    const result = await tryTranscribeAudioAttachments(["a1"]);

    expect(result).toEqual({ status: "no_audio" });
  });
});
