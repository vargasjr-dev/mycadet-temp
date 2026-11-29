import type { ComposerConfiguration } from "@/domains/chat/hooks/use-composer-configuration";
import type { ModeSelection } from "@/domains/chat/hooks/use-mode-selection";

export const modePickerProfiles = [
  { name: "auto", label: "Auto" },
  { name: "balanced", label: "Balanced" },
  { name: "quality-optimized", label: "Quality" },
  { name: "latency-optimized", label: "Fast" },
  { name: "cost-optimized", label: "Budget" },
  { name: "os-beta", label: "OS Beta" },
].map((entry) => ({
  ...entry,
  provider: "cadet" as const,
  model: "claude-fable-5",
}));

/** The composer configuration CONTEXT's surface: menu chrome + the send gate. */
export function composerConfigurationFixture(): ComposerConfiguration {
  return {
    open: true,
    setOpen: () => {},
    readyForDraft: true,
  };
}

/** The mode picker's selection surface the settings menu renders from. */
export function composerModeSelectionFixture(): ModeSelection {
  return {
    mode: "balanced",
    modeReady: true,
    selectMode: async () => true,
    profiles: modePickerProfiles,
    allProfiles: modePickerProfiles,
    favorites: modePickerProfiles.slice(0, 5),
    preferences: {
      favoriteModeIds: [],
      lastModeId: null,
      lastAutonomy: null,
    },
    preferencesAvailable: true,
    supportsPreferences: true,
  };
}
