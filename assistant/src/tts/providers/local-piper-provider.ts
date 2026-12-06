/**
 * Local Piper TTS provider adapter.
 *
 * Synthesizes speech on the assistant's own machine by shelling out to a
 * Piper command-line binary (github.com/rhasspy/piper). Text is piped to
 * the process's stdin; the engine writes a WAV file. The binary and voice
 * model are user-provided — this provider ships no binaries and downloads
 * no models, and it needs no API key.
 *
 * Batch-only for now: `synthesize` returns the complete WAV buffer.
 * Piper does offer raw-PCM output (`--output-raw`), which is the path to
 * media-stream (telephony) playability — deferred until the engine
 * distribution layer lands, so the catalog advertises no PCM playback and
 * the call path falls back to a cloud provider.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getConfig } from "../../config/loader.js";
import type { TtsLocalPiperProviderConfig } from "../../config/schemas/tts.js";
import { getModelsDir } from "../../util/layout.js";
import { getLogger } from "../../util/logger.js";
import type { TtsProviderDefinition } from "../provider-definition.js";
import type {
  TtsProvider,
  TtsProviderCapabilities,
  TtsSynthesisRequest,
  TtsSynthesisResult,
} from "../types.js";

const log = getLogger("tts:local-piper");

const PIPER_TIMEOUT_MS = 120_000;

export class LocalPiperTtsError extends Error {
  readonly userFacing: boolean;

  constructor(message: string, options?: { userFacing?: boolean }) {
    super(message);
    this.name = "LocalPiperTtsError";
    this.userFacing = options?.userFacing ?? false;
  }
}

/**
 * Runs one process to completion, feeding `stdinText` and capturing the
 * binary stdout (WAV bytes) plus text stderr.
 */
export interface SpawnResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
}

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<SpawnResult>;

function runProcess(
  command: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LocalPiperTtsError("Synthesis cancelled"));
      return;
    }

    let settled = false;
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });

    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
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
          new LocalPiperTtsError(
            `The Piper binary "${command}" was not found. Install Piper or set services.tts.providers.local-piper.binaryPath.`,
            { userFacing: true },
          ),
        );
        return;
      }
      reject(
        new LocalPiperTtsError(`Failed to run "${command}": ${error.message}`),
      );
    });

    child.on("close", (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout: Buffer.concat(stdout), stderr });
    });

    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

/**
 * Resolve the voice model path: an explicit `voicePath` wins; a `voice`
 * name (e.g. `en_US-amy-medium`) resolves to the shared models directory.
 * Returns `undefined` when neither is set so the caller can raise a setup
 * error naming both knobs.
 */
function resolvePiperVoicePath(
  config: TtsLocalPiperProviderConfig,
): string | undefined {
  if (config.voicePath?.trim()) {
    return config.voicePath.trim();
  }
  const voice = config.voice?.trim();
  if (!voice) {
    return undefined;
  }
  return join(getModelsDir(), "piper", `${voice}.onnx`);
}

export class LocalPiperProvider {
  private readonly config: TtsLocalPiperProviderConfig;
  private readonly run: ProcessRunner;
  private readonly fileExists: (path: string) => boolean;

  constructor(options: {
    config: TtsLocalPiperProviderConfig;
    /** Injectable for tests; defaults to the real process runner. */
    runner?: ProcessRunner;
    fileExists?: (path: string) => boolean;
  }) {
    this.config = options.config;
    this.run = options.runner ?? runProcess;
    this.fileExists = options.fileExists ?? existsSync;
  }

  async synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult> {
    const voicePath = resolvePiperVoicePath(this.config);
    if (!voicePath) {
      throw new LocalPiperTtsError(
        "No Piper voice configured. Set services.tts.providers.local-piper.voice to a voice name (e.g. en_US-amy-medium) or voicePath to a .onnx voice model file.",
        { userFacing: true },
      );
    }
    if (!this.fileExists(voicePath)) {
      throw new LocalPiperTtsError(
        `The Piper voice model "${voicePath}" was not found. Download the voice and set services.tts.providers.local-piper.voice or voicePath.`,
        { userFacing: true },
      );
    }

    const dir = await mkdtemp(join(tmpdir(), "cadet-local-piper-"));
    try {
      const wavPath = join(dir, "speech.wav");
      const piper = await this.run(
        this.config.binaryPath,
        ["--model", voicePath, "--output_file", wavPath],
        request.text,
        PIPER_TIMEOUT_MS,
        request.signal,
      );
      if (piper.exitCode !== 0) {
        throw new LocalPiperTtsError(
          `Piper exited with code ${piper.exitCode}: ${piper.stderr.slice(-300)}`,
        );
      }

      const audio = await readFile(wavPath).catch(() => {
        throw new LocalPiperTtsError("Piper produced no audio output.", {
          userFacing: true,
        });
      });

      log.debug(
        { bytes: audio.byteLength, textLength: request.text.length },
        "Local Piper synthesis complete",
      );
      return { audio, contentType: "audio/wav" };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export function createLocalPiperProvider(): TtsProvider {
  const capabilities: TtsProviderCapabilities = {
    supportsStreaming: false,
    supportedFormats: ["wav"],
  };

  return {
    id: "local-piper",
    capabilities,
    synthesize: (request) => {
      const config = getConfig().services.tts.providers["local-piper"];
      return new LocalPiperProvider({ config }).synthesize(request);
    },
  };
}

// ---------------------------------------------------------------------------
// Provider definition
// ---------------------------------------------------------------------------

/**
 * The complete Local Piper provider definition — catalog metadata plus the
 * runtime adapter — assembled into the canonical catalog by
 * `provider-catalog.ts`.
 */
export const localPiperTtsProviderDefinition: TtsProviderDefinition = {
  id: "local-piper",
  displayName: "Local Piper",
  subtitle:
    "Speech synthesis running on this machine via the Piper binary. No API key; audio never leaves your device.",
  supportsVoiceSelection: false,
  setupMode: "cli",
  setupHint:
    "Install the Piper binary and a voice model, then set services.tts.providers.local-piper in your daemon config.",
  callMode: "synthesized-play",
  allowNativeFallback: false,
  capabilities: {
    supportsStreaming: false,
    supportedFormats: ["wav"],
  },
  // Batch-only slice: no PCM playback over media-stream transports yet, so
  // the telephony playability gate routes call audio to a cloud provider.
  mediaStreamPlayback: { outputFormat: "none" },
  secretRequirements: [],
  credentialsGuide: {
    description:
      "Download the Piper binary for your platform and a voice model (.onnx) from the releases page.",
    url: "https://github.com/rhasspy/piper",
    linkLabel: "Open the Piper repository",
  },
  adapter: createLocalPiperProvider(),
};
