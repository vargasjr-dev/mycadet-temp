import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

import { getIsContainerized } from "../config/env-registry.js";
import { recordDaemonBootTime } from "../monitoring/daemon-boot-time.js";
import { markCurrentProcessAsMain } from "../runtime/process-role.js";
import { getErrorCode } from "../util/error-details.js";
import { getPidPath, getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { APP_VERSION } from "../version.js";
import { makeAddrInUseError } from "./startup-error.js";

const log = getLogger("lifecycle");

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return getErrorCode(err) === "EPERM";
  }
}

function readPid(): number | null {
  if (getIsContainerized()) {
    return null;
  } // Docker manages process lifecycle
  const pidPath = getPidPath();
  if (!existsSync(pidPath)) {
    return null;
  }
  try {
    const pid = parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

export function startPidFile(): () => void {
  // Only the owner may advance the monitor's recovery cutoff. A competing
  // launch must leave the live daemon's boot time untouched.
  mkdirSync(getWorkspaceDir(), { recursive: true });
  writePid(process.pid);
  markCurrentProcessAsMain();
  recordDaemonBootTime(Date.now());
  log.info({ version: APP_VERSION }, "Assistant starting");
  return () => cleanupPidFileIfOwner(process.pid);
}

function writePid(pid: number): void {
  if (getIsContainerized()) {
    return;
  } // Docker manages process lifecycle
  // The launcher and the Assistant can both publish the same child PID.
  // A second Assistant must not overwrite it before discovering a busy socket.
  const owner = readPid();
  if (owner === pid) {
    return;
  }
  if (owner !== null) {
    if (owner > 0 && isProcessRunning(owner)) {
      throw makeAddrInUseError(`Workspace already owned by process ${owner}`);
    }
    cleanupPidFileIfOwner(owner);
  }
  try {
    writeFileSync(getPidPath(), String(pid), { flag: "wx" });
  } catch (err) {
    if (getErrorCode(err) !== "EEXIST") {
      throw err;
    }
    if (readPid() !== pid) {
      throw makeAddrInUseError("Workspace PID file already in use", err);
    }
  }
}

function cleanupPidFile(): void {
  if (getIsContainerized()) {
    return;
  } // Docker manages process lifecycle
  const pidPath = getPidPath();
  if (existsSync(pidPath)) {
    unlinkSync(pidPath);
  }
}

/** Only remove the PID file if it belongs to the given process. Prevents a
 *  failing second startup from deleting the PID of an already-running Assistant. */
export function cleanupPidFileIfOwner(ownerPid: number): void {
  if (getIsContainerized()) {
    return;
  } // Docker manages process lifecycle
  const currentPid = readPid();
  if (currentPid === ownerPid) {
    cleanupPidFile();
  }
}
