import { spawn } from "node:child_process";

import { getCloudBaseUrl } from "@mycadet/shared";

import type { CliInvocation } from "./util";
import { resolveCliInvocation } from "./cli-invocation";
import { readCloudToken } from "./cloud-auth";
import { execOutput } from "./exec";
import type { LockfileAssistant } from "./lockfile-contract";
import { dockerResourceNames } from "./remotes/docker/common";
import { gatewayPairInvocation } from "./remotes/local/pair";
import { execViaTerminalSession } from "./remotes/cloud/exec";
import { appleContainerGatewayCommand } from "./remotes/apple-container/exec";
import { basetenGatewayCommand } from "./remotes/baseten/exec";
import { customGatewayCommand } from "./remotes/custom/exec";

/**
 * Run the gateway's own `devices` command (`gateway devices list --json`,
 * `gateway devices revoke <id>`) for ANY assistant topology and return its
 * stdout — each topology's own remote module owns its execution surface,
 * the same way `cadet pair`'s mint does: local runs the instance-pinned
 * `gateway` shim, Docker execs into the gateway container, apple-container
 * rides the management socket's captured exec, cloud goes through the
 * platform's terminal-session exec, and baseten through the sandbox
 * execution API (custom is an SSH stub until its invocation state exists).
 */
export async function runGatewayDevicesCommand(
  entry: LockfileAssistant,
  args: string[],
): Promise<string> {
  if (entry.cloud === "docker") {
    const container = dockerResourceNames(entry.assistantId).gatewayContainer;
    return execOutput(
      "docker",
      ["exec", container, "bun", "run", "gateway", "devices", ...args],
      { timeoutMs: 30_000 },
    );
  }
  if (entry.cloud === "cloud") {
    return cloudGatewayCommand(entry, ["devices", ...args]);
  }
  if (entry.cloud === "baseten") {
    return basetenGatewayCommand(entry, ["devices", ...args]);
  }
  if (entry.cloud === "custom") {
    return customGatewayCommand(entry, args);
  }
  if (entry.cloud === "apple-container") {
    return appleContainerGatewayCommand(entry, ["devices", ...args]);
  }
  const invocation = gatewayPairInvocation(entry);
  return execOutput("gateway", ["devices", ...args], {
    cwd: invocation.cwd,
    env: invocation.env,
    timeoutMs: 30_000,
  });
}

/**
 * Run a gateway CLI command on a cloud assistant — the platform's
 * terminal-session exec API, the same seam `cadet exec --service gateway`
 * drives (the platform runs it inside the gateway service's context).
 * Returns the command's stdout; its last line is the command's own output.
 */
export async function cloudGatewayCommand(
  entry: LockfileAssistant,
  args: string[],
): Promise<string> {
  const token = readCloudToken();
  if (!token) {
    throw new Error(
      "Not logged in. Run `cadet login` first to authenticate with Cadet Cloud.",
    );
  }
  const { output, exitCode } = await execViaTerminalSession(
    { assistantId: entry.assistantId, token, cloudUrl: getCloudBaseUrl() },
    ["bun", "run", "src/cli/index.ts", ...args],
    { timeoutMs: 30_000, service: "gateway" },
  );
  if (exitCode !== 0) {
    throw new Error(output.trim() || `gateway command exited ${exitCode}`);
  }
  return output;
}

// Fast loopback HTTP calls; well under the lifecycle-op timeouts.
const DEVICES_TIMEOUT_MS = 30_000;

/**
 * Mirrors one row of the gateway's `devices list --json` output. The gateway
 * stores only the HASHED device id, so `hashedDeviceId` is both the display
 * identifier and the revocation key.
 */
export interface DeviceRecord {
  hashedDeviceId: string;
  platform: string;
  issuedAt: number | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  /** Raw User-Agent observed when this device paired, or null. */
  pairingUserAgent?: string | null;
  /** Name the device reported for itself when pairing, or null. */
  clientReportedName?: string | null;
  /** True when this row is the hosting machine's own guardian credential. */
  isCurrentHost?: boolean;
}

type DevicesListResult =
  | { ok: true; devices: DeviceRecord[] }
  | { ok: false; error: string };

type DevicesRevokeResult = { ok: true } | { ok: false; error: string };

type CliRunResult = { ok: true; stdout: string } | { ok: false; error: string };

// The CLI prints an identity preamble before acting, so a failure transcript
// is multi-line; surface only the final "Error:" line when one exists.
function extractCliError(stderr: string, stdout: string): string {
  const errorLines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Error:"));
  const last = errorLines[errorLines.length - 1];
  if (last) {
    return last.slice("Error:".length).trim();
  }
  return (stderr || stdout).trim();
}

function runDevicesCli(
  invocation: CliInvocation,
  args: string[],
): Promise<CliRunResult> {
  return new Promise((resolve) => {
    const child = spawn(invocation.command, [...invocation.baseArgs, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let done = false;

    const finish = (result: CliRunResult) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      resolve(result);
    };

    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        ok: false,
        error: `Devices command timed out after ${DEVICES_TIMEOUT_MS / 1000} seconds`,
      });
    }, DEVICES_TIMEOUT_MS);

    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    child.on("close", (code) => {
      if (code === 0) {
        finish({ ok: true, stdout });
      } else {
        finish({ ok: false, error: extractCliError(stderr, stdout) });
      }
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        error: `Failed to spawn CLI: ${err.message}`,
      });
    });
  });
}

function toTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function parseDeviceRecords(stdout: string): DeviceRecord[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const devices = (parsed as { devices?: unknown }).devices;
  if (!Array.isArray(devices)) {
    return null;
  }

  const records: DeviceRecord[] = [];
  for (const entry of devices) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }
    const {
      hashedDeviceId,
      platform,
      issuedAt,
      expiresAt,
      lastUsedAt,
      pairingUserAgent,
      clientReportedName,
      isCurrentHost,
    } = entry as Record<string, unknown>;
    if (typeof hashedDeviceId !== "string" || typeof platform !== "string") {
      return null;
    }
    records.push({
      hashedDeviceId,
      platform,
      issuedAt: toTimestamp(issuedAt),
      expiresAt: toTimestamp(expiresAt),
      lastUsedAt: toTimestamp(lastUsedAt),
      pairingUserAgent: toText(pairingUserAgent),
      clientReportedName: toText(clientReportedName),
      // Tolerant passthrough: only a literal `true` survives.
      ...(isCurrentHost === true ? { isCurrentHost: true } : {}),
    });
  }
  return records;
}

export async function runDevicesList(
  assistantId: string,
): Promise<DevicesListResult> {
  const resolved = await resolveCliInvocation();
  const result = await runDevicesCli(resolved, [
    "devices",
    assistantId,
    "--json",
  ]);
  if (!result.ok) {
    return result;
  }
  const devices = parseDeviceRecords(result.stdout);
  if (!devices) {
    const snippet = result.stdout.trim().slice(0, 200);
    return {
      ok: false,
      error: `CLI returned unparseable devices output: ${snippet}`,
    };
  }
  return { ok: true, devices };
}

export async function runDevicesRevoke(
  assistantId: string,
  hashedDeviceId: string,
): Promise<DevicesRevokeResult> {
  const resolved = await resolveCliInvocation();
  const result = await runDevicesCli(resolved, [
    "devices",
    "revoke",
    hashedDeviceId,
    assistantId,
    "--yes",
    "--json",
  ]);
  return result.ok ? { ok: true } : result;
}
