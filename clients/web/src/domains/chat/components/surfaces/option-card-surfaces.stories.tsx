import type { Meta, StoryObj } from "@storybook/react-vite";

import type { Surface } from "@/domains/chat/types/types";

import { OnboardingChoiceCard } from "@/domains/chat/components/onboarding-choice-card";
import { TranscriptColumn } from "@/domains/chat/transcript/transcript-column";

import { SurfaceRouter } from "./surface-router";

/**
 * The chat surfaces whose options are `OptionCard`s, side by side so their
 * marks, selected look and keyboard behaviour can be compared in one place.
 * The single-choice surface lives in `Chat/Surfaces/ChoiceAndCopy`.
 */
const meta: Meta = {
  title: "Chat/Surfaces/OptionCards",
  parameters: {
    layout: "padded",
    controls: { disable: true },
  },
  decorators: [
    (Story) => (
      <TranscriptColumn>
        <Story />
      </TranscriptColumn>
    ),
  ],
};

export default meta;
type Story = StoryObj;

const taskPreferencesSurface: Surface = {
  surfaceId: "task-preferences-surface",
  surfaceType: "task_preferences",
  data: {},
};

/**
 * Multi-select tiles. Select a few, then "Other": its free-text field opens
 * under the grid.
 */
export const TaskPreferences: Story = {
  render: () => (
    <SurfaceRouter surface={taskPreferencesSurface} onAction={() => {}} />
  ),
};

/**
 * The onboarding card's second phase holds the same tiles. Choose
 * "Let's chat" to reach them.
 */
export const OnboardingChoice: Story = {
  render: () => (
    <OnboardingChoiceCard
      onSelectSpecific={() => {}}
      onSubmitTasks={() => {}}
    />
  ),
};
