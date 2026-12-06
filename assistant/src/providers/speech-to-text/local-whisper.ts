import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import type { SttModelFamily } from "../../stt/types.js";
import { SttError } from "../../stt/types.js";
import { getModelsDir } from "../../util/layout.js";

const FFMPEG_TIMEOUT_MS = 30_000;
const WHISPER_TIMEOUT_MS = 300_000;

const LocalWhisperConfigSchema = z.object({
  /**
   * Path to the whisper.cpp command-line binary. A bare name resolves
   * through `PATH`; a path containing a separator is used as-is.
   */
  binaryPath: z.string().trim().min(1).default("whisper-cli"),
  /**
   * Path to the ggml model file. When unset, the provider derives
   * `<modelsDir>/ggml-<family>.bin` and reports a setup error if the
   * file is not there.
   */
  modelPath: z.string().trim().min(1).optional(),
});

type LocalWhisperConfig = z.infer<typeof LocalWhisperConfigSchema>;

function resolveLocalWhisperModelPath(
  config: LocalWhisperConfig,
  family: SttModelFamily,
): string {
  return config.modelPath ?? join(getModelsDir(), `ggml-${family}.bin`);
}

/**
 * Map the configured spoken language to a whisper.cpp `-l` value.
 *
 * Whisper detects the language natively, so `"multi"` (the config default,
 * meaningful only for Deepgram's code-switching mode) means "omit". A real
 * code is trimmed to its primary subtag — whisper.cpp matches ISO 639-1
 * codes and rejects region suffixes like `en-US`.
 */
function whisperLanguageArg(language: string | undefined): string[] {
  if (!language || language === "multi") {
    return [];
  }
  const primary = language.split("-")[0]?.trim().toLowerCase();
  if (!primary) {
    return [];
  }
  return ["-l", primary];
}

/** Extension for the raw capture file, derived from the MIME type. */
function extensionFromMime(mimeType: string): string {
  const map: Record<string, string> = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/webm": "webm",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/flac": "flac",
  };
  const base = mimeType.split(";")[0].trim().toLowerCase();
  return map[base] ?? "bin";
}

export interface SpawnResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runProcess(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SttError("provider-error", "Transcription cancelled"));
      return;
    }

    let settled = false;
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error.code === "ENOENT") {
        reject(
          new SttError(
            "provider-error",
            `The whisper.cpp binary "${command}" was not found. Install whisper.cpp or set services.stt.providers.local-whisper.binaryPath.`,
            { userFacing: true },
          ),
        );
        return;
      }
      reject(
        new SttError(
          "provider-error",
          `Failed to run "${command}": ${error.message}`,
        ),
      );
    });

    child.on("close", (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

/** Extract the transcript from whisper.cpp console output. */
function parseWhisperOutput(stdout: string): string {
  return stdout
    .split("\n")
    .map((line) => line.replace(/^\s*\[[^\]]*\]\s*/, "").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .trim();
}

/**
 * Whisper transcription on the assistant's own machine, shelling out to a
 * whisper.cpp command-line binary.
 *
 * Audio arrives in whatever format the client captured; ffmpeg converts it
 * to the 16 kHz mono WAV the engine requires. The binary and model file are
 * user-provided — this provider ships no binaries and downloads no models.
 */
/** Runs one process to completion; mirrors `runProcess`'s shape. */
export type ProcessRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<SpawnResult>;

export class LocalWhisperProvider {
  private readonly config: LocalWhisperConfig;
  private readonly family: SttModelFamily;
  private readonly language: string | undefined;
  private readonly run: ProcessRunner;
  private readonly fileExists: (path: string) => boolean;

  constructor(options: {
    config: unknown;
    family: SttModelFamily;
    language?: string;
    /** Injectable for tests; defaults to the real process runner. */
    runner?: ProcessRunner;
    fileExists?: (path: string) => boolean;
  }) {
    this.config = LocalWhisperConfigSchema.parse(options.config ?? {});
    this.family = options.family;
    this.language = options.language;
    this.run = options.runner ?? runProcess;
    this.fileExists = options.fileExists ?? existsSync;
  }

  async transcribe(
    audio: Buffer,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<{ text: string }> {
    const modelPath = resolveLocalWhisperModelPath(this.config, this.family);
    if (!this.fileExists(modelPath)) {
      throw new SttError(
        "provider-error",
        `The Whisper model file "${modelPath}" was not found. Download the ggml-${this.family} model and set services.stt.providers.local-whisper.modelPath.`,
        { userFacing: true },
      );
    }

    const dir = await mkdtemp(join(tmpdir(), "cadet-local-whisper-"));
    try {
      const rawPath = join(dir, `capture.${extensionFromMime(mimeType)}`);
      await writeFile(rawPath, audio);

      const wavPath = join(dir, "capture-16k.wav");
      const ffmpeg = await this.run(
        "ffmpeg",
        [
          "-y",
          "-i",
          rawPath,
          "-acodec",
          "pcm_s16le",
          "-ar",
          "16000",
          "-ac",
          "1",
          wavPath,
        ],
        FFMPEG_TIMEOUT_MS,
        signal,
      );
      if (ffmpeg.exitCode !== 0) {
        throw new SttError(
          "invalid-audio",
          `Audio conversion failed: ${ffmpeg.stderr.slice(-300)}`,
        );
      }

      const whisper = await this.run(
        this.config.binaryPath,
        ["-m", modelPath, "-f", wavPath, ...whisperLanguageArg(this.language)],
        WHISPER_TIMEOUT_MS,
        signal,
      );
      if (whisper.exitCode !== 0) {
        throw new SttError(
          "provider-error",
          `whisper.cpp exited with code ${whisper.exitCode}: ${whisper.stderr.slice(-300)}`,
        );
      }

      return { text: parseWhisperOutput(whisper.stdout) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
