import type { Meta, StoryObj } from "@storybook/react-vite";

import { client as daemonClient } from "@/generated/daemon/client.gen";
import { stubClientFetch } from "@/lib/stub-client-fetch";

import { WorkspaceFileHistory } from "./workspace-file-history";

const DIFF = `diff --git a/notes/plan.md b/notes/plan.md
--- a/notes/plan.md
+++ b/notes/plan.md
@@ -1,3 +1,4 @@
 # Project plan
-Ship it on Friday.
+Ship it on Monday.
+Tell the team first.
 ## Next steps
`;

const VERSIONS = [
  { id: "a1", added: 2, removed: 1, deleted: false, current: true },
  { id: "b2", added: 14, removed: 0, deleted: false, current: false },
  { id: "c3", added: 0, removed: 9, deleted: true, current: false },
  { id: "d4", added: null, removed: null, deleted: false, current: false },
].map((version, index) => ({
  ...version,
  changedAt: new Date(Date.UTC(2026, 0, 10 - index, 9, 30)).toISOString(),
}));

const meta: Meta<typeof WorkspaceFileHistory> = {
  title: "Workspace/File history",
  component: WorkspaceFileHistory,
  args: {
    assistantId: "assistant-1",
    path: "notes/plan.md",
    name: "plan.md",
    onRestored: () => {},
  },
  beforeEach: () =>
    stubClientFetch(daemonClient, (request) =>
      new URL(request.url).pathname.endsWith("/history")
        ? Response.json({ versions: VERSIONS, truncated: true })
        : Response.json({ diff: DIFF }),
    ),
};

export default meta;

type Story = StoryObj<typeof WorkspaceFileHistory>;

/** Current, restorable, deleted, and binary versions, with older ones gone. */
export const Versions: Story = {};

/** A file the workspace has not committed yet, or never will. */
export const Empty: Story = {
  beforeEach: () =>
    stubClientFetch(daemonClient, () =>
      Response.json({ versions: [], truncated: false }),
    ),
};
