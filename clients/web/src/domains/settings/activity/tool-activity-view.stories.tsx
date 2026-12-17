import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn, userEvent, within } from "storybook/test";

import { ToolActivityView } from "./tool-activity-view";
import type { ToolActivity } from "./use-tool-activity";

const NOW = Date.now();

function row(overrides: Partial<ToolActivity>): ToolActivity {
  return {
    id: "inv",
    conversationId: "conv-1",
    conversationTitle: "Weekly report",
    toolName: "bash",
    input: '{"command":"git log --since=1.week --oneline"}',
    result:
      "963e094 refactor: let startup tasks own teardown\n719b300 test: colocate suites",
    decision: "allow",
    outcome: "ran",
    riskLevel: "Low",
    matchedTrustRuleId: null,
    durationMs: 340,
    createdAt: NOW - 2 * 60_000,
    argBytes: null,
    resultBytes: null,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    inferenceProfile: null,
    inferenceProfileSource: null,
    ...overrides,
  };
}

const INVOCATIONS: ToolActivity[] = [
  row({ id: "1" }),
  row({
    id: "2",
    toolName: "web_fetch",
    input: '{"url":"https://example.com/changelog"}',
    result: "error: Request timed out after 30000ms",
    decision: "error",
    outcome: "failed",
    durationMs: 30_000,
    createdAt: NOW - 14 * 60_000,
  }),
  row({
    id: "3",
    toolName: "bash",
    input: '{"command":"rm -rf ~/Downloads/*"}',
    result: "denied",
    decision: "denied",
    outcome: "blocked",
    riskLevel: "High",
    durationMs: 4,
    conversationTitle: null,
    createdAt: NOW - 3 * 3_600_000,
  }),
  row({
    id: "4",
    toolName: "file_read",
    input: '{"path":"notes/standup.md"}',
    result: "# Standup\n- shipped the history panel",
    durationMs: 12,
    createdAt: NOW - 26 * 3_600_000,
  }),
];

const meta: Meta<typeof ToolActivityView> = {
  title: "Settings/ToolActivityView",
  component: ToolActivityView,
  parameters: { layout: "padded" },
  args: {
    invocations: INVOCATIONS,
    toolNames: ["bash", "file_read", "web_fetch"],
    filter: {},
    onFilterChange: fn(),
    isPending: false,
    isError: false,
    hasNextPage: true,
    isFetchingNextPage: false,
    onLoadMore: fn(),
    onRetry: fn(),
  },
  decorators: [
    (Story) => (
      <div className="max-w-[720px]">
        <Story />
      </div>
    ),
  ],
};
export default meta;

type Story = StoryObj<typeof ToolActivityView>;

export const Default: Story = {};

export const RowOpened: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText("web_fetch"));
  },
};

export const NoMatches: Story = {
  args: { invocations: [], filter: { outcome: "blocked" }, hasNextPage: false },
};
