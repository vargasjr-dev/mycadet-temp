import { useAssistantSupports } from "./utils";

export const MIN_VERSION = "0.11.0";

/** Render-path gate for the Channels tab's Assistant Access controls. */
export function useSupportsChannelAccessControls(): boolean {
  return useAssistantSupports(MIN_VERSION);
}
