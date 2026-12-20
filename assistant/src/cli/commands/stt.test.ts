/**
 * Tests for the `assistant stt` CLI command group (IPC transport).
 *
 * Validates:
 *   - `stt transcribe --file <audio>` maps to the stt_transcribe_file IPC method
 *   - `stt transcribe --file <video>` maps to the same method with correct filePath
 *   - `--json` flag produces structured JSON on stdout
 *   - Client-side extension validation rejects unsupported types without calling IPC
 *   - IPC error path sets process.exitCode = 1
 *   - Empty transcript produces "No speech detected" output
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { useCliRequests } from "../../__tests__/requests-mock.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";

const ipc = useCliRequests();

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

/** The result that cliIpcCall will return. */
let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
} = {
  ok: true,
  result: {
    transcript: "hello world",
    provider: "openai-whisper",
    durationSeconds: 1.5,
  },
};

const { registerSttCommand } = await import("./stt.js");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function runCommand(args: string[]) {
  return runCliCommand(registerSttCommand, args);
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  ipc.on("stt_transcribe_file", () => mockIpcResult);
  mockIpcResult = {
    ok: true,
    result: {
      transcript: "hello world",
      provider: "openai-whisper",
      durationSeconds: 1.5,
    },
  };
  process.exitCode = 0;
});

// ---------------------------------------------------------------------------
// IPC routing — audio file
// ---------------------------------------------------------------------------

describe("stt transcribe audio file", () => {
  test("calls stt_transcribe_file with correct filePath for .wav", async () => {
    const { exitCode } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()).toBeDefined();
    expect(ipc.lastCall()?.method).toBe("stt_transcribe_file");
    expect(ipc.lastCall()?.params).toHaveProperty(
      "body.filePath",
      "/tmp/audio.wav",
    );
  });

  test("prints transcript to stdout on success", async () => {
    const { exitCode, stdout } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("hello world");
  });
});

// ---------------------------------------------------------------------------
// IPC routing — video file
// ---------------------------------------------------------------------------

describe("stt transcribe video file", () => {
  test("calls stt_transcribe_file with correct filePath for .mp4", async () => {
    const { exitCode } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/video.mp4",
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()).toBeDefined();
    expect(ipc.lastCall()?.method).toBe("stt_transcribe_file");
    expect(ipc.lastCall()?.params).toHaveProperty(
      "body.filePath",
      "/tmp/video.mp4",
    );
  });
});

// ---------------------------------------------------------------------------
// JSON output
// ---------------------------------------------------------------------------

describe("--json flag", () => {
  test("outputs JSON with ok: true and transcript fields", async () => {
    const { exitCode, stdout } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
      "--json",
    ]);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.transcript).toBe("hello world");
    expect(parsed.provider).toBe("openai-whisper");
    expect(typeof parsed.durationSeconds).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// Client-side extension validation (no IPC call)
// ---------------------------------------------------------------------------

describe("client-side extension validation", () => {
  test("unsupported extension exits with code 1 without calling IPC", async () => {
    const { exitCode } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.xyz",
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
  });

  test("unsupported extension with --json outputs JSON error to stdout", async () => {
    const { exitCode, stdout } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.xyz",
      "--json",
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Unsupported file type");
  });
});

// ---------------------------------------------------------------------------
// IPC error path
// ---------------------------------------------------------------------------

describe("IPC error path", () => {
  test("IPC failure sets process.exitCode = 10", async () => {
    mockIpcResult = { ok: false, error: "provider not configured" };

    const { exitCode } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
    ]);

    expect(exitCode).toBe(10);
  });

  test("IPC failure with --json outputs JSON error to stdout", async () => {
    mockIpcResult = { ok: false, error: "provider not configured" };

    const { exitCode, stdout } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
      "--json",
    ]);

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("provider not configured");
  });
});

// ---------------------------------------------------------------------------
// Empty transcript
// ---------------------------------------------------------------------------

describe("empty transcript", () => {
  test("empty transcript prints 'No speech detected' to stdout", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        transcript: "",
        provider: "openai-whisper",
        durationSeconds: 0.5,
      },
    };

    const { exitCode, stdout } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("No speech detected");
  });

  test("empty transcript with --json outputs ok: true with empty transcript", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        transcript: "",
        provider: "openai-whisper",
        durationSeconds: 0.5,
      },
    };

    const { exitCode, stdout } = await runCommand([
      "stt",
      "transcribe",
      "--file",
      "/tmp/audio.wav",
      "--json",
    ]);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.transcript).toBe("");
    expect(parsed.provider).toBe("openai-whisper");
  });
});
