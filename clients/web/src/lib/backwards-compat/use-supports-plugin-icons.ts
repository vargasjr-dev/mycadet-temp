import { useAssistantSupports } from "./utils";

export const MIN_VERSION = "0.10.5";

export function useSupportsPluginIcons(): boolean {
  return useAssistantSupports(MIN_VERSION);
}
