import { isElectron } from "@/runtime/is-electron";

export function setAssistantName(name: string): void {
  if (!isElectron()) {
    return;
  }
  window.cadet?.identity?.setName(name);
}
