import { describe, expect, mock, test } from "bun:test";

import { SttError } from "../../stt/types.js";
import { LocalWhisperProvider } from "./local-whisper.js";

const calls: Array<{ command: string; args: Array<string> }> = [];

type SpawnOptions = {
  whisperStdout?: string;
  exitCode?: number;
  failWith?: Error;
};

function makeFakeSpawn(options: SpawnOptions) {
  return (command: string, args: Array<string>) => {
    calls.push({ command, args });
    const stdoutCbs: Array<(chunk: Buffer) => void> = [];
    const closeCbs: Array<(...args: Array<unknown>) => void> = [];
    const child = {
      stdout: {
        on: (_: string, cb: (chunk: Buffer) => void) => stdoutCbs.push(cb),
      },
      stderr: { on: (_: string, cb: (chunk: Buffer) => void) => {} },
      on: (event: string, cb: (...args: Array<unknown>) => void) => {
        if (event === "close") {
          closeCbs.push(cb);
        }
        if (event === "error" && options.failWith) {
          cb(options.failWith);
        }
      },
      kill: () => {},
    };
    queueMicrotask(() => {
      if (options.failWith) {
        return;
      }
      const out = options.whisperStdout;
      if (command !== "ffmpeg" && out) {
        stdoutCbs.forEach((cb) => cb(Buffer.from(out)));
      }
      closeCbs.forEach((cb) => cb(options.exitCode ?? 0, null));
    });
    return child;
  };
}

let spawnImpl = makeFakeSpawn({});

mock.module("node:child_process", () => ({
  spawn: (command: string, args: Array<string>) => spawnImpl(command, args),
}));

mock.module("node:fs", () => ({
  existsSync: (path: string) => !String(path).includes("nonexistent"),
}));

function makeProvider(overrides: Record<string, unknown> = {}) {
  return new LocalWhisperProvider({
    config: { modelPath: "/models/fake.bin", ...overrides },
    family: "base",
  });
}

describe("LocalWhisperProvider.transcribe", () => {
  test("converts to 16 kHz mono wav, transcribes, and strips timestamps", async () => {
    spawnImpl = makeFakeSpawn({
      whisperStdout: "[00:00:00.000 --> 00:00:01.140]  Hello there.",
    });
    const provider = makeProvider();

    const result = await provider.transcribe(Buffer.alloc(4), "audio/webm");

    expect(result.text).toBe("Hello there.");
    expect(calls[0].command).toBe("ffmpeg");
    expect(calls[0].args).toContain("16000");
    expect(calls[1].command).toBe("whisper-cli");
    expect(calls[1].args).toContain("/models/fake.bin");
    expect(calls[1].args).not.toContain("-l");
  });

  test("trims the configured language to its primary subtag", async () => {
    spawnImpl = makeFakeSpawn({ whisperStdout: "Hi." });
    const provider = makeProvider();
    const languageBound = new LocalWhisperProvider({
      config: { modelPath: "/models/fake.bin" },
      family: "base",
      language: "en-US",
    });

    await provider.transcribe(Buffer.alloc(4), "audio/webm");
    await languageBound.transcribe(Buffer.alloc(4), "audio/webm");

    expect(calls[1].args).not.toContain("-l");
    expect(calls[5].args).toContain("en");
  });

  test("surfaces a nonzero engine exit as a provider error", () => {
    spawnImpl = makeFakeSpawn({ exitCode: 1 });
    const provider = makeProvider();

    expect(provider.transcribe(Buffer.alloc(4), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });

  test("surfaces a missing binary as a user-facing setup error", () => {
    spawnImpl = makeFakeSpawn({
      failWith: Object.assign(new Error("spawn gone"), { code: "ENOENT" }),
    });
    const provider = makeProvider();

    expect(provider.transcribe(Buffer.alloc(4), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });
});

describe("model setup errors", () => {
  test("rejects with a user-facing error when the model file is missing", () => {
    const provider = new LocalWhisperProvider({
      config: { modelPath: "/nonexistent/ggml-base.bin" },
      family: "base",
    });

    expect(provider.transcribe(Buffer.alloc(1), "audio/webm")).rejects.toThrow(
      SttError,
    );
  });
});
