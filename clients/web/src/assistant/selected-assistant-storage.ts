import {
  getLocalSetting,
  removeLocalSetting,
  setLocalSetting,
} from "@/utils/local-settings";

export const SELECTED_ASSISTANT_STORAGE_KEY = "cadet:selectedAssistantId";

export function readSelectedAssistantId(): string | null {
  return getLocalSetting(SELECTED_ASSISTANT_STORAGE_KEY, "") || null;
}

export function writeSelectedAssistantId(id: string): void {
  setLocalSetting(SELECTED_ASSISTANT_STORAGE_KEY, id);
}

export function clearSelectedAssistantId(): void {
  removeLocalSetting(SELECTED_ASSISTANT_STORAGE_KEY);
}
