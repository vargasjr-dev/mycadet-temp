import { isElectron } from "@/runtime/is-electron";

export async function ensureMainWindowVisible(): Promise<void> {
  if (!isElectron()) {
    return;
  }
  await window.cadet?.mainWindow.ensureVisible();
}

export async function setOnboardingWindow(active: boolean): Promise<void> {
  if (!isElectron()) {
    return;
  }
  await window.cadet?.mainWindow.setOnboarding(active);
}
