import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

import { sameWindowsPath } from "./windows-path";

export type CliLauncherUninstallResult = "removed" | "not-owned" | "blocked";

type LauncherOwnership = {
  launcherVersion?: number;
  ownerId?: string;
  sourcePath: string;
  version: string;
};

export interface CliLauncherPaths {
  binDir: string;
  executable: string;
  ownership: string;
}

const LEGACY_LAUNCHER_ENTRIES = ["cadet.exe", "bun.exe"] as const;

export type RegistryRunner = (
  command: string,
  args: string[],
) => string | undefined;

export const systemRegistryRunner: RegistryRunner = (command, args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });

const ENVIRONMENT_CHANGE_SCRIPT = [
  "$signature = '[System.Runtime.InteropServices.DllImport(\"user32.dll\", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint message, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);'",
  "$native = Add-Type -MemberDefinition $signature -Name NativeMethods -Namespace Cadet -PassThru",
  "$result = [UIntPtr]::Zero",
  '$native::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$result) | Out-Null',
].join("; ");

export function resolveCliLauncherPaths(
  localAppData: string,
  releaseChannel = "production",
): CliLauncherPaths {
  const channelSegment = releaseChannel
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  const installName =
    releaseChannel === "production"
      ? "Cadet"
      : `Cadet-${channelSegment || "nonproduction"}`;
  const binDir = path.join(localAppData, installName, "bin");
  return {
    binDir,
    executable: path.join(binDir, "cadet.cmd"),
    ownership: path.join(binDir, ".cadet-owned.json"),
  };
}

function readOwnership(paths: CliLauncherPaths): LauncherOwnership | undefined {
  try {
    const ownership = JSON.parse(
      readFileSync(paths.ownership, "utf8"),
    ) as LauncherOwnership;
    return typeof ownership.sourcePath === "string" &&
      typeof ownership.version === "string" &&
      (ownership.ownerId === undefined || typeof ownership.ownerId === "string")
      ? ownership
      : undefined;
  } catch {
    return undefined;
  }
}

function isLegacyOwnership(ownership: LauncherOwnership): boolean {
  return (
    ownership.launcherVersion === undefined && ownership.ownerId === undefined
  );
}

function isOwnedByExpectedInstaller(
  ownership: LauncherOwnership,
  expectedOwnerId?: string,
): boolean {
  if (!expectedOwnerId) {
    return true;
  }
  if (ownership.ownerId !== undefined) {
    return sameWindowsPath(ownership.ownerId, expectedOwnerId);
  }
  return isLegacyOwnership(ownership);
}

function readUserPath(run: RegistryRunner): string | undefined {
  return readRegistryPath("HKCU\\Environment", run);
}

function readRegistryPath(
  key: string,
  run: RegistryRunner,
): string | undefined {
  try {
    const output = run("reg.exe", ["QUERY", key]);
    const match = output?.match(/\bPath\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im);
    if (match) {
      return match[1].trim();
    }
    return /\bPath\s+REG_/i.test(output ?? "") ? undefined : "";
  } catch {
    return undefined;
  }
}

function writeUserPath(value: string, run: RegistryRunner): void {
  run("reg.exe", [
    "ADD",
    "HKCU\\Environment",
    "/v",
    "Path",
    "/t",
    "REG_EXPAND_SZ",
    "/d",
    value,
    "/f",
  ]);
  try {
    run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      ENVIRONMENT_CHANGE_SCRIPT,
    ]);
  } catch {}
}

export function uninstallCliLauncher(
  paths: CliLauncherPaths,
  run: RegistryRunner = systemRegistryRunner,
  expectedOwnerId?: string,
): CliLauncherUninstallResult {
  const ownership = readOwnership(paths);
  if (!ownership || !isOwnedByExpectedInstaller(ownership, expectedOwnerId)) {
    return "not-owned";
  }
  const userPath = readUserPath(run);
  if (userPath === undefined) {
    throw new Error("Unable to read the Windows user PATH.");
  }
  const ownedTargets = isLegacyOwnership(ownership)
    ? // Compiled-era installs owned cadet.exe/bun.exe by name; a source-era
      // cadet.cmd from a newer install must go too.
      [
        ...LEGACY_LAUNCHER_ENTRIES.map((name) => path.join(paths.binDir, name)),
        paths.executable,
      ]
    : [paths.executable];
  const pending = ownedTargets
    .map((target) => ({
      target,
      staging: path.join(
        paths.binDir,
        `.${path.basename(target)}.uninstalling`,
      ),
    }))
    .filter((file) => existsSync(file.target) || existsSync(file.staging));
  const moved: typeof pending = [];
  const restoreMoved = (): void => {
    for (const file of moved.reverse()) {
      if (!existsSync(file.target) && existsSync(file.staging)) {
        try {
          renameSync(file.staging, file.target);
        } catch {}
      }
    }
  };
  try {
    for (const file of pending) {
      if (existsSync(file.target) && existsSync(file.staging)) {
        restoreMoved();
        return "blocked";
      }
      if (!existsSync(file.staging)) {
        renameSync(file.target, file.staging);
      }
      moved.push(file);
    }
  } catch {
    restoreMoved();
    return "blocked";
  }
  const currentEntries = userPath.split(";").filter(Boolean);
  const entries = currentEntries.filter(
    (entry) => !sameWindowsPath(entry, paths.binDir),
  );
  if (entries.length !== currentEntries.length) {
    try {
      writeUserPath(entries.join(";"), run);
    } catch (error) {
      restoreMoved();
      throw error;
    }
  }
  for (const file of moved) {
    try {
      rmSync(file.staging, { recursive: true, force: true });
    } catch {}
  }
  if (moved.some((file) => existsSync(file.staging))) {
    return "blocked";
  }
  rmSync(paths.ownership, { force: true });
  return "removed";
}
