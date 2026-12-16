import type { Meta, StoryObj } from "@storybook/react-vite";

import {
  useWatchers,
  type Watcher,
  watcherEventsQueryOptions,
} from "@/domains/schedules/hooks/use-watchers";
import { withQueryCache } from "@/lib/story-query-cache";

import { WatcherDetailPanel } from "./watcher-detail-panel";
import { makeWatcher, makeWatcherEvent } from "./watcher-fixtures";
import { WatchersSection } from "./watchers-section";

const ASSISTANT_ID = "asst_story";

const EVENTS = [
  makeWatcherEvent({
    id: "retrying",
    summary: "Email from Dana: checkout is down for everyone in Europe",
    disposition: "pending",
    attempts: 2,
    retryAt: Date.UTC(2026, 0, 1, 9, 36),
    llmAction: "Agent turn failed (PROVIDER_UNAVAILABLE)",
  }),
  makeWatcherEvent({
    id: "failed",
    summary: "Email from Sam: refund request",
    disposition: "error",
    llmAction: "Background job timed out after 900000ms",
  }),
  makeWatcherEvent({ id: "processed", summary: "Email from Lee: newsletter" }),
];

function WatcherStory({ watcher }: { watcher: Watcher }) {
  const { update } = useWatchers(ASSISTANT_ID);
  return (
    <div className="flex flex-col gap-6 p-6 md:flex-row">
      <div className="w-[520px] max-w-full">
        <WatchersSection
          watchers={[
            watcher,
            makeWatcher({
              id: "watcher-2",
              name: "New GitHub issues",
              providerId: "github",
              pollIntervalMs: 30_000,
              enabled: false,
              lastError: "401 unauthorized",
            }),
          ]}
          selectedWatcherId={watcher.id}
          onSelect={() => {}}
          onToggle={() => {}}
        />
      </div>
      <div className="h-[900px] w-[420px] max-w-full">
        <WatcherDetailPanel
          assistantId={ASSISTANT_ID}
          watcher={watcher}
          update={update}
          onClose={() => {}}
        />
      </div>
    </div>
  );
}

const meta: Meta<typeof WatcherStory> = {
  title: "Schedules/WatcherDetailPanel",
  component: WatcherStory,
  parameters: { layout: "fullscreen" },
  decorators: [
    withQueryCache((client) => {
      client.setQueryData(
        watcherEventsQueryOptions(ASSISTANT_ID, "watcher-1").queryKey,
        EVENTS,
      );
    }),
  ],
};
export default meta;

type Story = StoryObj<typeof WatcherStory>;

export const Default: Story = { args: { watcher: makeWatcher() } };

export const TurnedOffAfterError: Story = {
  args: {
    watcher: makeWatcher({
      enabled: false,
      lastError:
        "Disabled after 5 consecutive errors. Last: 503 Service Unavailable",
    }),
  },
};
