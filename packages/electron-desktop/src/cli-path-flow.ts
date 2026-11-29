/**
 * UX orchestration for "Install cadet Command…": wraps the CLI installer
 * primitives with confirmation/success dialogs and clipboard help. The flows
 * are platform-free — the installer owns the per-platform shim, PATH, and
 * runtime mechanics — and surface failures via showErrorBox, never throwing
 * to the caller.
 */
import { dialog } from "electron";

import {
  ensureCliRuntime,
  getCliPathInstallState,
  getPathRepairHelp,
  getShimPath,
  installShim,
  uninstallShim,
} from "./cli-path-installer";

// Shared by both flows: they mutate the same wrapper file, and re-entrant
// runs stack dialogs and overwrite each other's answers.
let flowInFlight = false;

/** Whether an install/uninstall flow is currently running. */
export function isCliPathFlowInFlight(): boolean {
  return flowInFlight;
}

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : "Unknown error";

async function confirmReplaceForeignFile(): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: "Replace existing cadet file?",
    detail:
      `A "cadet" file already exists at ${getShimPath()} but wasn't ` +
      "installed by Cadet (it may have been installed by npm with a custom " +
      "prefix). Do you want to replace it with the Cadet Cloud command?",
    buttons: ["Replace", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

async function showInstallSuccessDialog(): Promise<void> {
  const state = await getCliPathInstallState();
  const shimPath = getShimPath();
  const repairHelp =
    (state.kind === "installed" || state.kind === "shadowed") && !state.inPath
      ? getPathRepairHelp()
      : undefined;

  let detail: string;
  if (state.kind === "shadowed") {
    detail =
      `The cadet command is installed at ${shimPath}, but another ` +
      `"cadet" was found at ${state.shadowedBy} and will take precedence ` +
      "in your terminal. That install is fine to keep — hatching local " +
      `assistants runs through it — and the app-managed version stays at ` +
      shimPath +
      ".";
    if (repairHelp) {
      detail += ` Also, ${repairHelp}`;
    }
  } else if (repairHelp) {
    detail = `The cadet command is installed at ${shimPath}, but ` + repairHelp;
  } else {
    // `installed` in PATH, plus a defensive default for anything else.
    detail =
      `The cadet command is installed at ${shimPath}. ` +
      'Open a new terminal and run "cadet".';
  }

  await dialog.showMessageBox({
    type: "info",
    message: "Cadet CLI installed",
    detail,
  });
}

export async function runInstallCliCommandFlow(): Promise<void> {
  if (flowInFlight) {
    return;
  }
  flowInFlight = true;
  try {
    const result = installShim({ overwriteForeign: false });
    if (result === "needs-overwrite-confirmation") {
      if (!(await confirmReplaceForeignFile())) {
        return;
      }
      installShim({ overwriteForeign: true });
    } else if (result === "foreign") {
      // The Windows arm never overwrites a foreign shim; report and stop.
      await dialog.showMessageBox({
        type: "warning",
        message: "Cadet CLI not installed",
        detail:
          `A "cadet" file already exists at ${getShimPath()} but wasn't ` +
          "installed by Cadet, so it was left in place.",
      });
      return;
    }

    try {
      await ensureCliRuntime();
    } catch (err) {
      throw new Error(
        `The cadet command was installed at ${getShimPath()}, but ` +
          `downloading the CLI runtime failed: ${errorMessage(err)}. Use ` +
          '"Repair cadet Command" in the Cadet menu to retry now, or it ' +
          "will be retried automatically the next time it's needed.",
      );
    }

    await showInstallSuccessDialog();
  } catch (err) {
    dialog.showErrorBox("Failed to install cadet command", errorMessage(err));
  } finally {
    flowInFlight = false;
  }
}

export async function runUninstallCliCommandFlow(): Promise<void> {
  if (flowInFlight) {
    return;
  }
  flowInFlight = true;
  try {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: "Uninstall cadet command?",
      detail: `This removes the cadet command at ${getShimPath()}.`,
      buttons: ["Uninstall", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) {
      return;
    }

    const resultDialogs = {
      removed: {
        type: "info",
        message: "Cadet command uninstalled",
        detail: "The cadet command was removed.",
      },
      "not-ours": {
        type: "warning",
        message: "Cadet command not removed",
        detail:
          `The file at ${getShimPath()} wasn't installed by Cadet, ` +
          "not removing it.",
      },
      absent: {
        type: "info",
        message: "Nothing to uninstall",
        detail: "The cadet command is not installed.",
      },
      blocked: {
        type: "warning",
        message: "Cadet command not removed",
        detail:
          `The cadet command at ${getShimPath()} is in use. Close any ` +
          "terminals running it and try again.",
      },
    } as const;
    await dialog.showMessageBox(resultDialogs[uninstallShim()]);
  } catch (err) {
    dialog.showErrorBox("Failed to uninstall cadet command", errorMessage(err));
  } finally {
    flowInFlight = false;
  }
}
