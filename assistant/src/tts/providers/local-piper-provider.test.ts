import { writeFile } from "node:fs/promises";
import { describe, expect, test } from "bun:test";

import { TtsLocalPiperProviderConfigSchema } from "../../config/schemas/tts.js";
import {
  LocalPiperProvider,
  LocalPiperTtsError,
  type ProcessRunner,
} from "./local-piper-provider.js";

const FAKE_WAV = Buffer.from("RIFF----WAVE");

type RunnerScript = {
  wav?: Buffer;
  exitCode?: number;
  stderr?: string;
};

function fakeRunner(script: RunnerScript) {
  const calls: Array<{
    command: string;
    args: Array<string>;
    stdinText: string;
  }> = [];
  const runner: ProcessRunner = async (
    command,
    args,
    stdinText,
    _timeoutMs,
    _signal,
  ) => {
    calls.push({ command, args: [...args], stdinText });
    if (script.exitCode !== undefined && script.exitCode !== 0) {
      return {
        exitCode: script.exitCode,
        stdout: Buffer.alloc(0),
        stderr: script.stderr ?? "",
      };
    }
    const outputFile = args[args.indexOf("--output_file") + 1];
    if (!outputFile) {
      throw new Error("fake runner: no --output_file arg");
    }
    await writeFile(outputFile, script.wav ?? FAKE_WAV);
    return { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" };
  };
  return { calls, runner };
}

function makeProvider(
  script: RunnerScript,
  config: Record<string, unknown>,
  fileExists: (path: string) => boolean = () => true,
) {
  const fake = fakeRunner(script);
  const provider = new LocalPiperProvider({
    config: TtsLocalPiperProviderConfigSchema.parse(config),
    runner: fake.runner,
    fileExists,
  });
  return { provider, calls: fake.calls };
}

const REQUEST = { text: "Hello there", useCase: "message-playback" } as const;

describe("LocalPiperProvider.synthesize", () => {
  test("pipes the text to stdin and returns the wav bytes", async () => {
    const { provider, calls } = makeProvider(
      { wav: FAKE_WAV },
      { voicePath: "/voices/amy.onnx" },
    );

    const result = await provider.synthesize({ ...REQUEST });

    expect(result.audio).toEqual(FAKE_WAV);
    expect(result.contentType).toBe("audio/wav");
    expect(calls[0].command).toBe("piper");
    expect(calls[0].stdinText).toBe("Hello there");
    expect(calls[0].args).toEqual([
      "--model",
      "/voices/amy.onnx",
      "--output_file",
      expect.any(String),
    ]);
  });

  test("a voice name resolves under the models directory", async () => {
    const { provider, calls } = makeProvider({}, { voice: "en_US-amy-medium" });

    await provider.synthesize({ ...REQUEST });

    expect(calls[0].args[1]).toMatch(/piper[\\/]en_US-amy-medium\.onnx$/);
  });

  test("an explicit voicePath wins over the voice name", async () => {
    const { provider, calls } = makeProvider(
      {},
      { voice: "en_US-amy-medium", voicePath: "/voices/custom.onnx" },
    );

    await provider.synthesize({ ...REQUEST });

    expect(calls[0].args[1]).toBe("/voices/custom.onnx");
  });

  test("no voice configured raises a user-facing setup error", () => {
    const { provider } = makeProvider({}, {});

    expect(provider.synthesize({ ...REQUEST })).rejects.toThrow(
      "No Piper voice configured",
    );
  });

  test("a missing voice file raises a user-facing setup error", () => {
    const { provider } = makeProvider(
      {},
      { voicePath: "/voices/gone.onnx" },
      () => false,
    );

    expect(provider.synthesize({ ...REQUEST })).rejects.toThrow(
      'voice model "/voices/gone.onnx" was not found',
    );
  });

  test("a nonzero engine exit surfaces the engine stderr", () => {
    const { provider } = makeProvider(
      { exitCode: 1, stderr: "onnx runtime boom" },
      { voicePath: "/voices/amy.onnx" },
    );

    expect(provider.synthesize({ ...REQUEST })).rejects.toThrow(
      "onnx runtime boom",
    );
  });

  test("a missing piper binary surfaces a user-facing install message", () => {
    const provider = new LocalPiperProvider({
      config: TtsLocalPiperProviderConfigSchema.parse({
        binaryPath: "definitely-not-piper-a7c3",
        voicePath: "/voices/amy.onnx",
      }),
      fileExists: () => true,
    });

    expect(provider.synthesize({ ...REQUEST })).rejects.toThrow(
      /was not found\. Install Piper/,
    );
  });

  test("errors carry the LocalPiperTtsError type", () => {
    const { provider } = makeProvider({}, {});

    expect(provider.synthesize({ ...REQUEST })).rejects.toBeInstanceOf(
      LocalPiperTtsError,
    );
  });
});
