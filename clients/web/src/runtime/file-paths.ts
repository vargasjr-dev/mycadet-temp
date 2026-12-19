import { isElectron } from "@/runtime/is-electron";

export function getNativePathForFile(file: File): string | null {
  if (!isElectron()) {
    return null;
  }
  return window.cadet?.paths?.getPathForFile(file) ?? null;
}
