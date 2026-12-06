import { describe, expect, test } from "bun:test";

import { SttError } from "../../stt/types.js";
import {
  LocalWhisperProvider,
  parseWhisperOutput,
  resolveLocalWhisperModelPath,
  whisperLanguageArg,
} from "./local-whisper.js";

describe("parseWhisperOutput", () => {
  test("strips segment timestamps and joins the remaining lines", () => {
    const stdout = [
      "[00:00:00.000 --> 00:00:02.140]  Hello there.",
      "[00:00:02.380 --> 00:00:04.900]  General Kenobi.",
    ].join("\n");
    expect(parseWhisperOutput(stdout)).toBe("Hello there. General Kenobi.");
  });

  test("returns empty for silence", () => {
    expect(parseWhisperOutput("")).toBe("");
    expect(parseWhisperOutput("[00:00:00.000 --> 00:00:01.000]  ")).toBe("");
  });

  test("keeps lines without timestamps", () => {
    expect(parseWhisperOutput("Just plain text")).toBe("Just plain text");
  });
});

describe("whisperLanguageArg", () => {
  test("drops the multi sentinel — Whisper detects natively", () => {
    expect(whisperLanguageArg("multi")).toEqual([]);
    expect(whisperLanguageArg(undefined)).toEqual([]);
  });

  test("trims a BCP-47 tag to its primary subtag", () => {
    expect(whisperLanguageArg("en-US")).toEqual(["-l", "en"]);
    expect(whisperLanguageArg("hi")).toEqual(["-l", "hi"]);
  });

  test("returns no args for a whitespace-only value", () => {
    expect(whisperLanguageArg("  ")).toEqual([]);
  });
});

describe("resolveLocalWhisperModelPath", () => {
  test("honors an explicit modelPath", () => {
    const path = resolveLocalWhisperModelPath(
      { binaryPath: "whisper-cli", modelPath: "/models/mine.bin" },
      "base",
    );
    expect(path).toBe("/models/mine.bin");
  });

  test("derives ggml-<family>.bin under the default models dir", () => {
    const path = resolveLocalWhisperModelPath(
      { binaryPath: "whisper-cli" },
      "tiny",
    );
    expect(path.endsWith("/ggml-tiny.bin")).toBe(true);
    expect(path.includes("mycadet/whisper")).toBe(true);
  });
});

describe("LocalWhisperProvider.transcribe", () => {
  test("rejects with a user-facing setup error when the model file is missing", () => {
    // No spawn/filesystem mocking: the model-path existence check runs
    // before anything else and the default derived path will not exist on
    // a test machine.
    const provider = new LocalWhisperProvider({
      config: {},
      family: "base",
    });
    expect(provider.transcribe(Buffer.alloc(1), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });
});
