/**
 * File history as reached from the viewer's header, with the assistant stubbed
 * at the daemon client's `fetch` so the real requests are built and sent.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { client as daemonClient } from "@/generated/daemon/client.gen";

import { WorkspaceFileViewer } from "./workspace-file-viewer";

const OLD_VERSION = "a".repeat(40);
const CURRENT_VERSION = "b".repeat(40);

const DIFF = `diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -0,0 +1,1 @@
+first draft
`;

function version(id: string, overrides = {}) {
  return {
    id,
    changedAt: "2026-01-01T00:00:00Z",
    added: 1,
    removed: 0,
    deleted: false,
    current: false,
    ...overrides,
  };
}

let content = "second draft";
let historyStatus = 200;
let restoreStatus = 200;
let versions = [version(OLD_VERSION)];
let restored: unknown[] = [];

const realFetch = daemonClient.getConfig().fetch;
const stubFetch: typeof fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/workspace/file/history")) {
      return historyStatus === 200
        ? Response.json({ versions, truncated: true })
        : Response.json({}, { status: historyStatus });
    }
    if (pathname.endsWith("/workspace/file/version")) {
      return Response.json({ diff: DIFF });
    }
    if (pathname.endsWith("/workspace/file/restore")) {
      restored.push(await request.json());
      if (restoreStatus !== 200) {
        return Response.json({}, { status: restoreStatus });
      }
      content = "first draft";
      return Response.json({ path: "notes.txt" });
    }
    return Response.json({
      path: "notes.txt",
      name: "notes.txt",
      size: 12,
      mimeType: "text/plain",
      modifiedAt: "2026-01-01T00:00:00Z",
      content,
      isBinary: false,
    });
  },
  { preconnect: () => undefined },
);
daemonClient.setConfig({ fetch: stubFetch });

beforeEach(() => {
  content = "second draft";
  historyStatus = 200;
  restoreStatus = 200;
  versions = [
    version(CURRENT_VERSION, { current: true }),
    version(OLD_VERSION),
  ];
  restored = [];
});
afterEach(cleanup);
afterAll(() => {
  daemonClient.setConfig({ fetch: realFetch });
});

async function openHistory(path = "notes.txt") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceFileViewer
        assistantId="assistant-1"
        selectedPath={path}
        viewMode="source"
        onChangeViewMode={() => {}}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Show file history" }),
  );
}

/** The collapsed rows, newest first. */
async function versionRows() {
  await screen.findByText("Recent versions");
  return screen
    .getAllByRole("button")
    .filter((button) => button.textContent?.includes("+1"));
}

describe("workspace file history", () => {
  test("restores an older version and shows the restored file", async () => {
    await openHistory();
    const [, older] = await versionRows();
    fireEvent.click(older!);
    expect(await screen.findByText("first draft")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    expect(restored).toEqual([]);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("notes.txt");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(restored).toEqual([{ path: "notes.txt", version: OLD_VERSION }]),
    );
    await waitFor(() =>
      expect(screen.queryByText("Recent versions")).toBeNull(),
    );
    expect(await screen.findByText("first draft")).toBeTruthy();
  });

  test("does not offer to restore the current version or a deletion", async () => {
    versions = [
      version(CURRENT_VERSION, { current: true }),
      version(OLD_VERSION, { deleted: true }),
    ];
    await openHistory();
    for (const row of await versionRows()) {
      fireEvent.click(row);
    }

    expect(screen.getByText("Current")).toBeTruthy();
    expect(screen.getByText("File deleted")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Restore this version" }),
    ).toBeNull();
  });

  test("keeps the dialog open and says so when a restore fails", async () => {
    restoreStatus = 409;
    await openHistory();
    const [, older] = await versionRows();
    fireEvent.click(older!);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore this version" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));

    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "The file was not changed",
    );
  });

  test("explains an assistant that is too old to have history", async () => {
    historyStatus = 404;
    await openHistory();
    expect(
      await screen.findByText(/needs a newer version of your assistant/),
    ).toBeTruthy();
  });

  test("explains a file with no saved versions", async () => {
    versions = [];
    await openHistory();
    expect(await screen.findByText(/No saved versions yet/)).toBeTruthy();
  });
});
