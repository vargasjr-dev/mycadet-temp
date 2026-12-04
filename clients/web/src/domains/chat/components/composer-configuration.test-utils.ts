import type { ComposerConfiguration } from "@/domains/chat/hooks/use-composer-configuration";
import type { ModelProfileSelection } from "@/domains/chat/hooks/use-model-profile-selection";

export const modelProfileFixtures = [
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
export function composerModelProfileSelectionFixture(): ModelProfileSelection {
  return {
    modelProfile: "balanced",
    modelProfileReady: true,
    selectModelProfile: async () => true,
    profiles: modelProfileFixtures,
    allProfiles: modelProfileFixtures,
    favorites: modelProfileFixtures.slice(0, 5),
    preferencesAvailable: true,
    supportsPreferences: true,
  };
}

/**
 * The daemon's composer preferences the selection legs record — the wire
 * keys stay mode-named (`lastModeId`/`favoriteModeIds`), a daemon contract.
 */
export function composerPreferencesFixture() {
  return {
    favoriteModeIds: [] as string[],
    lastModeId: null as string | null,
    lastAutonomy: null as string | null,
  };
}
