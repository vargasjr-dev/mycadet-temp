import { isElectron } from "@/runtime/is-electron";
import { type UpdateState } from "@mycadet/ipc-contract";

/** Snapshot the current update state. Returns idle off Electron. */
export async function getUpdateState(): Promise<UpdateState> {
  if (!isElectron()) {
    return { status: "idle" };
  }
  return (await window.cadet?.update?.getState()) ?? { status: "idle" };
}

/** Quit and install the downloaded update. No-op off Electron. */
export async function installUpdate(): Promise<void> {
  if (!isElectron()) {
    return;
  }
  await window.cadet?.update?.install();
}

/** Subscribe to update state changes. Returns an unsubscribe function. */
export function onUpdateState(
  callback: (state: UpdateState) => void,
): () => void {
  if (!isElectron()) {
    return () => undefined;
  }
  return window.cadet?.update?.onState(callback) ?? (() => undefined);
}
