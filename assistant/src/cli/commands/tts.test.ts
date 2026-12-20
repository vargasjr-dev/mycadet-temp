/**
 * Tests for the `assistant tts` CLI command group (IPC transport).
 *
 * Validates:
 *   - synthesize --text forwards text and default useCase to tts_synthesize_cli
 *   - --voice is forwarded as voiceId
 *   - --use-case phone-call is forwarded correctly
 *   - --json with success emits structured JSON on stdout
 *   - IPC error sets non-zero exit code
 *   - No text provided exits with code 1 without calling IPC
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../__tests__/requests-mock.js";

const ipc = useCliRequests();

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

/** The result that cliIpcCall will return. */
let mockIpcResult: { ok: boolean; result?: unknown; error?: string } = {
  ok: true,
  result: { audioBase64: "dGVzdA==", contentType: "audio/mpeg" },
};

/** Optional per-method result overrides (falls back to `mockIpcResult`). */
let ipcResponders: Record<
  string,
  { ok: boolean; result?: unknown; error?: string }
> = {};

/** Controls whether stdin mock returns text or throws. */
let stdinReturnsText = false;

// Stdin is read via fd 0 through the shared helper, never by reopening
// "/dev/stdin" (which fails ENXIO for pipe read-ends).
mock.module("../../util/read-stdin.js", () => ({
  STDIN_FD: 0,
  readStdinSync: () => {
    if (stdinReturnsText) {
      return "piped text";
    }
    throw new Error("stdin unavailable");
  },
}));

const { registerTtsCommand } = await import("./tts.js");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeErr: () => {},
    writeOut: () => {},
  });
  registerTtsCommand(program);
  return program;
}

async function runCommand(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const localStdout: string[] = [];
  const localStderr: string[] = [];

  // Suppress isTTY so stdin fallback is reachable in test environments.
  const originalIsTTY = process.stdin.isTTY;
  Object.defineProperty(process.stdin, "isTTY", {
    value: undefined,
    configurable: true,
  });

  process.stdout.write = (chunk: unknown) => {
    const s = typeof chunk === "string" ? chunk : String(chunk);
    localStdout.push(s);
    return true;
  };

  process.stderr.write = (chunk: unknown) => {
    localStderr.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };

  process.exitCode = 0;

  try {
    const program = buildProgram();
    await program.parseAsync(["node", "assistant", ...args]);
  } catch {
    if (process.exitCode === 0) {
      process.exitCode = 1;
    }
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    Object.defineProperty(process.stdin, "isTTY", {
      value: originalIsTTY,
      configurable: true,
    });
  }

  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;

  return {
    exitCode,
    stdout: localStdout.join(""),
    stderr: localStderr.join(""),
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  ipc.on(
    /^(config_get|config_set|tts_synthesize_cli)$/,
    ({ method }) => ipcResponders[method] ?? mockIpcResult,
  );
  ipcResponders = {};
  mockIpcResult = {
    ok: true,
    result: { audioBase64: "dGVzdA==", contentType: "audio/mpeg" },
  };
  stdinReturnsText = false;
  process.exitCode = 0;
});

// ---------------------------------------------------------------------------
// synthesize — basic IPC dispatch
// ---------------------------------------------------------------------------

describe("tts synthesize — IPC dispatch", () => {
  test("--text 'hello world' sends tts_synthesize_cli with text and default useCase", async () => {
    const { exitCode } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hello world",
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()).toBeDefined();
    expect(ipc.lastCall()?.method).toBe("tts_synthesize_cli");
    expect(ipc.lastCall()?.params).toHaveProperty("body.text", "hello world");
    expect(ipc.lastCall()?.params).toHaveProperty(
      "body.useCase",
      "message-playback",
    );
  });

  test("--voice my-voice-id is forwarded as voiceId", async () => {
    const { exitCode } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hi",
      "--voice",
      "my-voice-id",
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()?.params).toHaveProperty(
      "body.voiceId",
      "my-voice-id",
    );
  });

  test("--use-case phone-call is forwarded correctly", async () => {
    const { exitCode } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hi",
      "--use-case",
      "phone-call",
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()?.params).toHaveProperty("body.useCase", "phone-call");
  });

  test("no --voice flag omits voiceId from params", async () => {
    await runCommand(["tts", "synthesize", "--text", "hi"]);

    expect(ipc.lastCall()?.params?.body).not.toHaveProperty("voiceId");
  });
});

// ---------------------------------------------------------------------------
// synthesize — JSON output
// ---------------------------------------------------------------------------

describe("tts synthesize — --json output", () => {
  test("success with --json emits structured JSON on stdout", async () => {
    mockIpcResult = {
      ok: true,
      result: { audioBase64: "dGVzdA==", contentType: "audio/mpeg" },
    };

    const { exitCode, stdout } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hi",
      "--json",
    ]);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(typeof parsed.path).toBe("string");
    expect(parsed.contentType).toBe("audio/mpeg");
    expect(typeof parsed.sizeBytes).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// synthesize — IPC error path
// ---------------------------------------------------------------------------

describe("tts synthesize — IPC error", () => {
  test("IPC error sets non-zero exit code", async () => {
    mockIpcResult = { ok: false, error: "daemon error" };

    const { exitCode } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hi",
    ]);

    expect(exitCode).not.toBe(0);
  });

  test("IPC error with --json emits JSON error on stdout", async () => {
    mockIpcResult = { ok: false, error: "daemon error" };

    const { exitCode, stdout } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hi",
      "--json",
    ]);

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("daemon error");
  });
});

// ---------------------------------------------------------------------------
// synthesize — no text provided
// ---------------------------------------------------------------------------

describe("tts synthesize — no text", () => {
  test("no text provided exits code 1 without calling IPC", async () => {
    // stdinReturnsText is false (default), so stdin reading will throw.
    const { exitCode } = await runCommand(["tts", "synthesize"]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// synthesize — audio bytes round-trip
// ---------------------------------------------------------------------------

describe("tts synthesize — base64 round-trip", () => {
  test("decoded audio bytes written to disk are byte-identical to what the daemon returns", async () => {
    const originalBytes = Buffer.from([0x49, 0x44, 0x33, 0x04]);
    const audioBase64 = originalBytes.toString("base64");

    mockIpcResult = {
      ok: true,
      result: { audioBase64, contentType: "audio/mpeg" },
    };

    const outPath = join(tmpdir(), `tts-test-${randomUUID()}.mp3`);

    const { exitCode } = await runCommand([
      "tts",
      "synthesize",
      "--text",
      "hi",
      "--output",
      outPath,
    ]);

    expect(exitCode).toBe(0);
    // Real fs: read the written file back and compare bytes.
    expect(readFileSync(outPath).equals(originalBytes)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// voice — routes to the active provider's config key
// ---------------------------------------------------------------------------

describe("tts voice — active-provider routing", () => {
  function respondProvider(provider: string): void {
    ipcResponders.config_get = {
      ok: true,
      result: { services: { tts: { provider } } },
    };
    ipcResponders.config_set = { ok: true, result: {} };
  }

  test("managed (cadet) writes to services.tts.providers.cadet.model", async () => {
    respondProvider("cadet");

    const { exitCode } = await runCommand(["tts", "voice", "aura-2-zeus-en"]);

    expect(exitCode).toBe(0);
    const setCall = ipc.lastCall("config_set");
    expect(setCall).toBeDefined();
    expect(setCall?.params).toHaveProperty(
      "body.path",
      "services.tts.providers.cadet.model",
    );
    expect(setCall?.params).toHaveProperty("body.value", "aura-2-zeus-en");
  });

  test("an ElevenLabs voice id on a cloud assistant still writes cadet.model", async () => {
    respondProvider("cadet");

    const { exitCode } = await runCommand([
      "tts",
      "voice",
      "pqHfZKP75CvOlQylNhV4",
    ]);

    expect(exitCode).toBe(0);
    const setCall = ipc.lastCall("config_set");
    expect(setCall?.params).toHaveProperty(
      "body.path",
      "services.tts.providers.cadet.model",
    );
  });

  test("elevenlabs writes to services.tts.providers.elevenlabs.voiceId", async () => {
    respondProvider("elevenlabs");

    const { exitCode } = await runCommand(["tts", "voice", "abc123"]);

    expect(exitCode).toBe(0);
    const setCall = ipc.lastCall("config_set");
    expect(setCall?.params).toHaveProperty(
      "body.path",
      "services.tts.providers.elevenlabs.voiceId",
    );
  });

  test("defaults to elevenlabs when no provider is configured", async () => {
    ipcResponders.config_get = { ok: true, result: {} };
    ipcResponders.config_set = { ok: true, result: {} };

    const { exitCode } = await runCommand(["tts", "voice", "abc123"]);

    expect(exitCode).toBe(0);
    const setCall = ipc.lastCall("config_set");
    expect(setCall?.params).toHaveProperty(
      "body.path",
      "services.tts.providers.elevenlabs.voiceId",
    );
  });

  test("no voice id exits code 1 without touching config", async () => {
    respondProvider("cadet");

    const { exitCode } = await runCommand(["tts", "voice"]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall("config_set")).toBeUndefined();
  });

  test("--json emits the provider and path it wrote", async () => {
    respondProvider("cadet");

    const { exitCode, stdout } = await runCommand([
      "tts",
      "voice",
      "aura-2-luna-en",
      "--json",
    ]);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.provider).toBe("cadet");
    expect(parsed.path).toBe("services.tts.providers.cadet.model");
    expect(parsed.voiceId).toBe("aura-2-luna-en");
  });

  test("a config_set failure sets a non-zero exit code", async () => {
    ipcResponders.config_get = {
      ok: true,
      result: { services: { tts: { provider: "cadet" } } },
    };
    ipcResponders.config_set = { ok: false, error: "daemon error" };

    const { exitCode } = await runCommand(["tts", "voice", "aura-2-zeus-en"]);

    expect(exitCode).not.toBe(0);
  });
});
