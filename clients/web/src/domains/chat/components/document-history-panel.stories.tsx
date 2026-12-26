import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn, userEvent, within } from "storybook/test";

import {
  documentRevisionContentQueryOptions,
  documentRevisionsQueryOptions,
} from "@/domains/chat/hooks/use-document-revisions";
import { withQueryCache } from "@/lib/story-query-cache";

import { DocumentHistoryPanel } from "./document-history-panel";

const ASSISTANT_ID = "asst_story";
const SURFACE_ID = "doc-story";
const NOW = Date.now();

const CURRENT = `# Launch plan

We ship the beta to 50 teams on March 3.

## Risks
- Billing migration is not finished
- Support has no runbook yet
`;

const EARLIER = `# Launch plan

We ship the beta to 20 teams in March.

## Risks
- Billing migration is not finished
`;

const meta: Meta<typeof DocumentHistoryPanel> = {
  title: "Chat/DocumentHistoryPanel",
  component: DocumentHistoryPanel,
  parameters: { layout: "fullscreen" },
  args: {
    assistantId: ASSISTANT_ID,
    surfaceId: SURFACE_ID,
    currentContent: CURRENT,
    restoreDisabled: false,
    onClose: fn(),
    onRestore: fn(async () => {}),
  },
  decorators: [
    (Story) => (
      <div className="flex h-[640px] justify-end bg-[var(--surface-base)]">
        <Story />
      </div>
    ),
    withQueryCache((client) => {
      client.setQueryData(
        documentRevisionsQueryOptions(ASSISTANT_ID, SURFACE_ID).queryKey,
        [
          {
            revision: 6,
            author: "assistant",
            createdAt: NOW - 4 * 60_000,
            wordCount: 19,
            title: "Launch plan",
          },
          {
            revision: 4,
            author: "user",
            createdAt: NOW - 3 * 3_600_000,
            wordCount: 17,
            title: "Launch plan",
          },
          {
            revision: 1,
            author: "assistant",
            createdAt: NOW - 2 * 86_400_000,
            wordCount: 0,
            title: "Untitled Document",
          },
        ],
      );
      client.setQueryData(
        documentRevisionContentQueryOptions(ASSISTANT_ID, SURFACE_ID, 6)
          .queryKey,
        EARLIER,
      );
    }),
  ],
};
export default meta;

type Story = StoryObj<typeof DocumentHistoryPanel>;

export const Versions: Story = {};

export const ComparingAVersion: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByText("Before an assistant edit · 19 words"),
    );
  },
};
