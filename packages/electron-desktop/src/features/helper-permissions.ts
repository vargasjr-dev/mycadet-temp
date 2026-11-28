import { z } from "zod";

import { openHelperApp, spawnHelperForJson } from "./helper-spawn";

export type HelperPermissionKind =
  | "speechRecognition"
  | "inputMonitoring"
  | "screen";

export type HelperPermissionStatus =
  | "unknown"
  | "restricted"
  | "denied"
  | "not-determined"
  | "granted";

const HELPER_PERMISSION_STATUS_SCHEMA = z.object({
  status: z.enum([
    "unknown",
    "restricted",
    "denied",
    "not-determined",
    "granted",
  ]),
});

const REQUEST_FLAGS: Record<HelperPermissionKind, string> = {
  speechRecognition: "--request-speech-recognition",
  inputMonitoring: "--request-input-monitoring",
  screen: "--request-screen-recording",
};

/**
 * The helper's own status, from a freshly spawned instance of it — a fresh
 * launch re-reads its TCC status, the answer to give right after the user
 * flips a toggle in System Settings.
 */
export const queryFreshHelperPermission = async (
  kind: HelperPermissionKind,
): Promise<HelperPermissionStatus> => {
  const result = await queryBundledHelperPermission(kind);
  return HELPER_PERMISSION_STATUS_SCHEMA.parse(result).status;
};

/** Launches the helper app so its prompt (or its grant) takes. */
export const requestHelperPermission = async (
  kind: HelperPermissionKind,
): Promise<void> => {
  await openHelperApp([REQUEST_FLAGS[kind]]);
};

const queryBundledHelperPermission = async (
  kind: HelperPermissionKind,
): Promise<unknown> => spawnHelperForJson(["--permission-status", kind]);
