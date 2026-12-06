import { describe, expect, test } from "bun:test";

import { SttError } from "../../stt/types.js";
import { LocalWhisperProvider, type SpawnResult } from "./local-whisper.js";

type RunnerScript = Partial<Record<"ffmpeg" | "whisper", SpawnResult>>;

type FakeRunner = {
  runner: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<SpawnResult>;
  calls: Array<{ command: string; args: Array<string> }>;
};

function fakeRunner(script: RunnerScript): FakeRunner {
  const calls: Array<{ command: string; args: Array<string> }> = [];
  return {
    calls,
    runner(command, args, _timeoutMs, _signal) {
      calls.push({ command, args: [...args] });
      const result = command.startsWith("ffmpeg")
        ? (script.ffmpeg ?? { exitCode: 0, stdout: "", stderr: "" })
        : (script.whisper ?? { exitCode: 0, stdout: "", stderr: "" });
      return Promise.resolve(result);
    },
  };
}

function makeProvider(
  script: RunnerScript,
  overrides: Record<string, unknown> = {},
) {
  const fake = fakeRunner(script);
  const provider = new LocalWhisperProvider({
    config: { modelPath: "/models/fake.bin", ...overrides },
    family: "base",
    runner: fake.runner,
    fileExists: (path) => !path.includes("nonexistent"),
  });
  return { provider, calls: fake.calls };
}

describe("LocalWhisperProvider.transcribe", () => {
  test("converts to 16 kHz mono wav, transcribes, and strips timestamps", async () => {
    const { provider, calls } = makeProvider({
      whisper: {
        exitCode: 0,
        stdout: "[00:00:00.000 --> 00:00:01.140]  Hello there.",
        stderr: "",
      },
    });

    const result = await provider.transcribe(Buffer.alloc(4), "audio/webm");

    expect(result.text).toBe("Hello there.");
    expect(calls[0].command).toBe("ffmpeg");
    expect(calls[0].args).toContain("16000");
    expect(calls[1].command).toBe("whisper-cli");
    expect(calls[1].args).toContain("/models/fake.bin");
    expect(calls[1].args).not.toContain("-l");
  });

  test("omits the language flag for the multi sentinel", async () => {
    const { provider, calls } = makeProvider({});

    await provider.transcribe(Buffer.alloc(4), "audio/webm");

    expect(calls[1].args).not.toContain("-l");
  });

  test("trims the configured language to its primary subtag", async () => {
    const fake = fakeRunner({});
    const provider = new LocalWhisperProvider({
      config: { modelPath: "/models/fake.bin" },
      family: "base",
      language: "en-US",
      runner: fake.runner,
      fileExists: () => true,
    });

    await provider.transcribe(Buffer.alloc(4), "audio/webm");

    expect(fake.calls[1].args).toContain("en");
  });

  test("surfaces a nonzero engine exit as a provider error", () => {
    const { provider } = makeProvider({
      whisper: { exitCode: 1, stdout: "", stderr: "boom" },
    });

    expect(provider.transcribe(Buffer.alloc(4), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });

  test("surfaces a missing binary as a user-facing setup error", () => {
    const provider = new LocalWhisperProvider({
      config: { modelPath: "/models/fake.bin" },
      family: "base",
      runner: () => {
        throw new SttError(
          "provider-error",
          'The whisper.cpp binary "whisper-cli" was not found.',
          { userFacing: true },
        );
      },
      fileExists: () => true,
    });

    expect(provider.transcribe(Buffer.alloc(4), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });

  test("rejects with a user-facing error when the model file is missing", () => {
    const { provider } = makeProvider(
      {},
      { modelPath: "/nonexistent/ggml-base.bin" },
    );

    expect(provider.transcribe(Buffer.alloc(1), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });
});
