import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  ensureCliInstalled,
  getCliLocatorPath,
  isCliInstalled,
  provisionCliRuntime,
  resolveCliRuntimePaths,
  shQuote,
  writeFileAtomicSync,
} from "./cli-installer";
import {
  findExecutablesInPath,
  resolveShellPath,
  splitPathEntries,
} from "./shell-path";
import { resolveEnvironmentName } from "@mycadet/shared";
import { app, clipboard } from "electron";

import {
  getCliLauncherState,
  installCliLauncher,
  readUserPath,
  resolveCliLauncherPaths,
  systemRegistryRunner,
  uninstallCliLauncher,
  type RegistryRunner,
} from "./cli-launcher";
import { refreshDesktopMenuCliPath } from "./menu";
import { isFishShell } from "./shell-path";

export const PATH_EXPORT_LINE = 'export PATH="$HOME/.local/bin:$PATH"';
export const FISH_ADD_PATH_LINE = 'fish_add_path "$HOME/.local/bin"';

/** Ownership/migration marker embedded in every wrapper we write. */
export const WRAPPER_MARKER = "# cadet-cli-wrapper v1";

/** Directory the wrapper is installed into. */
export function getWrapperDir(): string {
  return path.join(homedir(), ".local", "bin");
}

/** Absolute path of the `cadet` PATH wrapper. */
export function getWrapperPath(): string {
  return path.join(getWrapperDir(), "cadet");
}

/**
 * Absolute path of the platform's `cadet` shim: the user-bin wrapper on
 * macOS/Linux, the launcher's cadet.cmd on Windows.
 */
export function getShimPath(): string {
  if (process.platform === "win32") {
    const options = resolveCliPathFlowOptions();
    return resolveCliLauncherPaths(options.localAppData, options.releaseChannel)
      .executable;
  }
  return getWrapperPath();
}

/**
 * Human instructions for repairing PATH resolution after an install, with the
 * fix copied to the clipboard. POSIX shells need the profile export (fish
 * persists PATH via fish_add_path, not an export); the Windows registry write
 * handles PATH itself, so there is nothing to repair by hand.
 */
export function getPathRepairHelp(): string | null {
  if (process.platform === "win32") {
    return null;
  }
  if (isFishShell()) {
    clipboard.writeText(FISH_ADD_PATH_LINE);
    return (
      "~/.local/bin isn't in your shell's PATH. The fish command to add " +
      "it has been copied to your clipboard. Run it once in a fish " +
      "terminal."
    );
  }
  clipboard.writeText(PATH_EXPORT_LINE);
  return (
    "~/.local/bin isn't in your shell's PATH. The line to add to your " +
    "shell profile has been copied to your clipboard."
  );
}

/**
 * Build the POSIX sh wrapper installed at `~/.local/bin/cadet`. The script
 * is machine-stable: all machine-specific paths flow through the locator
 * file, which the app rewrites on every launch, except the locator path
 * itself, which is embedded here.
 */
export function buildWrapperScript(): string {
  return [
    "#!/bin/sh",
    WRAPPER_MARKER,
    '# Installed by Cadet.app ("Install cadet Command"). Safe to delete.',
    `LOCATOR=${shQuote(getCliLocatorPath())}`,
    'if [ ! -f "$LOCATOR" ]; then',
    '  echo "cadet: CLI not set up yet. Launch Cadet.app once to finish setup." >&2',
    "  exit 1",
    "fi",
    '. "$LOCATOR"',
    'if [ ! -x "$CADET_BUN" ] || [ ! -e "$CADET_CLI_BIN" ]; then',
    '  echo "cadet: installation is incomplete. Launch Cadet.app once to repair it." >&2',
    "  exit 1",
    "fi",
    'exec "$CADET_BUN" "$CADET_CLI_BIN" "$@"',
    "",
  ].join("\n");
}

export type WrapperOwnership = "ours" | "foreign" | "absent";

/**
 * Classify what sits at the wrapper path. Anything present that can't be
 * read or lacks the marker (unreadable files, dangling symlinks,
 * marker-less symlink targets, e.g. an npm prefix pointed at `~/.local`)
 * reads as `foreign` so we never clobber it. Only a true no-entry is
 * `absent`; lstat is used so dangling symlinks still count as present.
 */
export function readWrapperOwnership(): WrapperOwnership {
  const wrapperPath = getWrapperPath();

  try {
    lstatSync(wrapperPath);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? "absent"
      : "foreign";
  }

  let content: string;
  try {
    content = readFileSync(wrapperPath, "utf8");
  } catch {
    return "foreign";
  }
  return content.includes(WRAPPER_MARKER) ? "ours" : "foreign";
}

/**
 * Install (or refresh) the PATH wrapper. Foreign files are never overwritten
 * unless the caller explicitly opts in after confirming with the user.
 */
export function installWrapper(opts: {
  overwriteForeign: boolean;
}): "installed" | "needs-overwrite-confirmation" {
  if (readWrapperOwnership() === "foreign" && !opts.overwriteForeign) {
    return "needs-overwrite-confirmation";
  }

  mkdirSync(getWrapperDir(), { recursive: true });
  writeFileAtomicSync(getWrapperPath(), buildWrapperScript(), 0o755);
  return "installed";
}

/**
 * Startup self-heal for PATH-wrapper users: when the wrapper is ours,
 * provision the pinned CLI so a version bump rewrites the locator promptly
 * instead of waiting for the next in-app CLI action. Absent/foreign wrappers
 * keep the lazy install path. Returns whether provisioning ran.
 */
export async function provisionCliForWrapper(): Promise<boolean> {
  if (readWrapperOwnership() !== "ours") {
    return false;
  }
  await ensureCliInstalled();
  await refreshDesktopMenuCliPath();
  return true;
}

/**
 * Install the platform's shim: the user-bin wrapper on macOS/Linux, the
 * launcher shim (with the runtime provisioned from the app bundle to point
 * at) on Windows. Foreign shims are never overwritten unless the caller
 * explicitly opts in after confirming with the user; the Windows arm never
 * overwrites a foreign shim and reports it instead.
 */
export function installShim(opts: {
  overwriteForeign: boolean;
}): "installed" | "needs-overwrite-confirmation" | "foreign" {
  if (process.platform === "win32") {
    const options = resolveCliPathFlowOptions();
    const runtime = provisionCliRuntime(
      resolveCliRuntimePaths(
        options.userDataDir,
        options.resourcesDir,
        options.version,
      ),
    );
    const sourcePath = path.join(runtime.installDir, "cadet.cmd");
    const paths = resolveCliLauncherPaths(
      options.localAppData,
      options.releaseChannel,
    );
    const state = installCliLauncher(
      sourcePath,
      options.version,
      paths,
      options.registryRunner,
      { ownerId: options.resourcesDir },
    );
    return state === "foreign" ? "foreign" : "installed";
  }
  return installWrapper(opts);
}

/**
 * Make the runtime behind the shim exist. The Windows arm already provisioned
 * it from the app bundle inside `installShim`; macOS/Linux download the
 * pinned build.
 */
export async function ensureCliRuntime(): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  await ensureCliInstalled();
}

/** Remove the shim, but only if it's one we installed. */
export function uninstallShim(): "removed" | "not-ours" | "absent" | "blocked" {
  if (process.platform === "win32") {
    const options = resolveCliPathFlowOptions();
    const paths = resolveCliLauncherPaths(
      options.localAppData,
      options.releaseChannel,
    );
    const result = uninstallCliLauncher(
      paths,
      options.registryRunner ?? systemRegistryRunner,
      options.resourcesDir,
    );
    return result === "not-owned" ? "not-ours" : result;
  }
  return uninstallWrapper();
}

/**
 * The packaged CLI provisioning every shell ships: Windows provisions the
 * runtime and refreshes the launcher shim on every launch (version bumps
 * re-point it); macOS/Linux self-heal only when the wrapper is ours. Returns
 * whether provisioning ran.
 */
export async function provisionCliForStartup(): Promise<boolean> {
  if (process.platform === "win32") {
    const options = resolveCliPathFlowOptions();
    const runtime = provisionCliRuntime(
      resolveCliRuntimePaths(
        options.userDataDir,
        options.resourcesDir,
        options.version,
      ),
    );
    const sourcePath = path.join(runtime.installDir, "cadet.cmd");
    const paths = resolveCliLauncherPaths(
      options.localAppData,
      options.releaseChannel,
    );
    const state = installCliLauncher(
      sourcePath,
      options.version,
      paths,
      options.registryRunner,
      { ownerId: options.resourcesDir },
    );
    return state === "installed" || state === "shadowed";
  }
  return provisionCliForWrapper();
}

export type CliPathInstallState =
  | { kind: "not-installed" }
  | { kind: "foreign-file" }
  | { kind: "installed"; inPath: boolean; runtimeReady: boolean }
  | {
      kind: "shadowed";
      shadowedBy: string;
      inPath: boolean;
      runtimeReady: boolean;
    };

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Determine how the `cadet` command resolves on the user's login-shell
 * PATH. `shadowed` means another executable wins over our wrapper (e.g. an
 * npm-global install earlier in PATH); symlink/case variants that resolve
 * to the wrapper itself don't count. Never throws: when login-shell PATH
 * resolution fails (null), degrades to `installed` with `inPath: false`
 * rather than reporting states we can't actually attest to.
 *
 * `runtimeReady` reports whether the pinned CLI runtime is provisioned; when
 * false the wrapper exists but can't run, and the menu offers a repair path.
 */
/** Provisioning inputs for the running packaged app. */
export function resolveCliPathFlowOptions(): {
  userDataDir: string;
  resourcesDir: string;
  localAppData: string;
  releaseChannel: string;
  version: string;
  registryRunner?: RegistryRunner;
} {
  return {
    userDataDir: app.getPath("userData"),
    resourcesDir: process.resourcesPath,
    localAppData:
      process.env.LOCALAPPDATA ??
      path.join(app.getPath("home"), "AppData", "Local"),
    releaseChannel: resolveEnvironmentName(),
    version: app.getVersion(),
  };
}

/**
 * The launcher's install state as the menu's CliPathInstallState — the
 * Windows arm of the same detection the wrapper answers, so the menu renders
 * from one state machine on every platform.
 */
export async function getCliLauncherMenuState(): Promise<CliPathInstallState> {
  const { localAppData, releaseChannel, registryRunner } =
    resolveCliPathFlowOptions();
  const paths = resolveCliLauncherPaths(localAppData, releaseChannel);
  const userPath = readUserPath(registryRunner ?? systemRegistryRunner);
  switch (getCliLauncherState(paths, undefined, userPath)) {
    case "missing":
      return { kind: "not-installed" };
    case "foreign":
      return { kind: "foreign-file" };
    case "shadowed":
      return {
        kind: "shadowed",
        shadowedBy: "(an earlier PATH entry)",
        inPath: true,
        runtimeReady: true,
      };
    case "stale":
      // Ownership or source drifted from this app; re-running the install
      // flow re-provisions, so surface the repair row.
      return { kind: "installed", inPath: false, runtimeReady: false };
    case "installed":
      return { kind: "installed", inPath: true, runtimeReady: true };
  }
}

/**
 * Determine how the `cadet` command resolves for the user. One state machine:
 * the shim's ownership (the user-bin wrapper on macOS/Linux, the launcher shim
 * on Windows), the runtime behind it, and the PATH that resolves it.
 * `shadowed` means another executable wins over ours (e.g. an npm-global
 * install earlier in PATH); symlink/case variants that resolve to the shim
 * itself don't count. Never throws: when PATH resolution fails (null),
 * degrades to `installed` with `inPath: false` rather than reporting states
 * we can't actually attest to.
 *
 * `runtimeReady` reports whether the CLI runtime is provisioned; when false
 * the shim exists but can't run, and the menu offers a repair path.
 */
export async function getCliPathInstallState(): Promise<CliPathInstallState> {
  if (process.platform === "win32") {
    return getCliLauncherMenuState();
  }

  const ownership = readWrapperOwnership();
  if (ownership === "absent") {
    return { kind: "not-installed" };
  }
  if (ownership === "foreign") {
    return { kind: "foreign-file" };
  }

  const runtimeReady = isCliInstalled();
  const shellPath = await resolveShellPath();
  if (shellPath === null) {
    return { kind: "installed", inPath: false, runtimeReady };
  }

  const wrapperPath = getWrapperPath();
  const [firstHit] = findExecutablesInPath("cadet", shellPath);
  const firstHitIsWrapper =
    firstHit !== undefined &&
    (firstHit === wrapperPath ||
      realpathOr(firstHit) === realpathOr(wrapperPath));

  const inPath =
    firstHitIsWrapper || splitPathEntries(shellPath).includes(getWrapperDir());

  if (firstHit !== undefined && !firstHitIsWrapper) {
    return { kind: "shadowed", shadowedBy: firstHit, inPath, runtimeReady };
  }
  return { kind: "installed", inPath, runtimeReady };
}

/** Remove the wrapper, but only if it's one we installed. */
export function uninstallWrapper(): "removed" | "not-ours" | "absent" {
  const ownership = readWrapperOwnership();
  if (ownership === "absent") {
    return "absent";
  }
  if (ownership === "foreign") {
    return "not-ours";
  }

  rmSync(getWrapperPath(), { force: true });
  return "removed";
}
