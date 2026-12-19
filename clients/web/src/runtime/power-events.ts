import { isElectron } from "@/runtime/is-electron";

export type PowerEventKind =
  | "suspend"
  | "resume"
  | "lock"
  | "unlock"
  | "active";

export interface PowerEvent {
  kind: PowerEventKind;
}

export function subscribeToPowerEvents(
  callback: (event: PowerEvent) => void,
): () => void {
  if (!isElectron()) {
    return () => undefined;
  }
  return window.cadet?.power.onEvent(callback) ?? (() => undefined);
}
