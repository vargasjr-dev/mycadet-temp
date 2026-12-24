import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Scope every command to this trial, never the developer's active assistant.
type Cadet = { exec: (...args: string[]) => Promise<void> };

export async function runTrial(
  run: (cadet: Cadet) => Promise<void>,
  options: { source?: string; signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const name = `eval-${crypto.randomUUID()}`;
  const root = await mkdtemp(join(tmpdir(), "cadet-eval-"));
  const env: NodeJS.ProcessEnv = {
    CADET_ENVIRONMENT: "test",
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    APPDATA: join(root, "config"),
    LOCALAPPDATA: join(root, "data"),
  };
  // The lifecycle probe needs Docker access, not the host's model credentials.
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "SystemRoot",
    "USERPROFILE",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "XDG_RUNTIME_DIR",
    "CADET_ASSISTANT_IMAGE",
    "CADET_GATEWAY_IMAGE",
    "CADET_CREDENTIAL_EXECUTOR_IMAGE",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  function invoke(args: string[], timeout: number) {
    return new Promise<void>((resolve, reject) => {
      const child = spawn("cadet", args, {
        env,
        cwd: root,
        stdio: ["ignore", "inherit", "inherit"],
        timeout,
        // Allow hatch and retire to finish their own cleanup on Ctrl-C.
        detached: process.platform !== "win32",
      });
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              `cadet ${args[0]} failed (${signal ?? code}) for ${name}`,
            ),
          );
      });
    });
  }

  let hatched = false;
  try {
    const source = options.source ? ["--source", options.source] : [];
    await invoke(
      ["hatch", "--remote", "docker", "--name", name, ...source],
      15 * 60_000,
    );
    hatched = true;
    options.signal?.throwIfAborted();
    await run({
      exec: (...args) => {
        options.signal?.throwIfAborted();
        return invoke(["exec", name, "--", ...args], 60_000);
      },
    });
    options.signal?.throwIfAborted();
  } finally {
    // Hatch can record an instance before its readiness check finishes.
    if (hatched || (await readdir(root)).length > 0) {
      try {
        await invoke(["retire", name, "--yes"], 3 * 60_000);
      } catch (error) {
        console.error(
          `Could not retire ${name}. Trial state preserved at ${root}`,
        );
        throw error;
      }
    }
    await rm(root, { recursive: true, force: true });
  }
}
