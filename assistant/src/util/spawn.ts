/**
 * Shared spawn-with-timeout helper used by the STT routes.
 */

import { delimiter } from "node:path";

/** Audio transcoding/splitting to WAV for Whisper. Relatively fast operation. */
export const FFMPEG_TRANSCODE_TIMEOUT_MS = 120_000;

/** Metadata extraction via ffprobe. Very fast — just reads headers. */
export const FFPROBE_TIMEOUT_MS = 15_000;

export function spawnWithTimeout(
  cmd: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    // Augment PATH so Homebrew-installed tools (ffmpeg, ffprobe)
    // are found even when the daemon runs as a bundled binary with minimal PATH.
    const proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      env: {
        ...process.env,
        PATH: [
          process.env.PATH,
          ...(process.platform === "darwin"
            ? ["/opt/homebrew/bin", "/usr/local/bin"]
            : []),
        ]
          .filter(Boolean)
          .join(delimiter),
      },
    });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Process timed out after ${timeoutMs}ms: ${cmd[0]}`));
    }, timeoutMs);
    // A cancelled caller stops the process rather than waiting out a transcode
    // it has already been told never happened.
    const onAbort = () => {
      proc.kill();
      reject(signal!.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    proc.exited.then(async (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      resolve({ exitCode, stdout, stderr });
    });
  });
}
