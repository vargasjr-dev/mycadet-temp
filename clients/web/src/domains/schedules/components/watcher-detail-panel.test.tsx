/**
 * The Watchers list and its detail panel over the real hook, with the
 * assistant stubbed at the daemon client's `fetch`.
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
} from "@testing-library/react";
import { useState } from "react";

import { useWatchers } from "@/domains/schedules/hooks/use-watchers";
import { client as daemonClient } from "@/generated/daemon/client.gen";

import { WatcherDetailPanel } from "./watcher-detail-panel";
import { makeWatcher, makeWatcherEvent } from "./watcher-fixtures";
import { WatchersSection } from "./watchers-section";

let watcher = makeWatcher();
let events = [makeWatcherEvent()];
let listStatus = 200;
let updateStatus = 200;
let updates: unknown[] = [];

const realFetch = daemonClient.getConfig().fetch;
const stubFetch: typeof fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const body = await request.json();
    if (request.url.endsWith("/watchers/update")) {
      updates.push(body);
      if (updateStatus !== 200) {
        return Response.json({}, { status: updateStatus });
      }
      watcher = {
        ...watcher,
        name: body.name ?? watcher.name,
        actionPrompt: body.action_prompt ?? watcher.actionPrompt,
        enabled: body.enabled ?? watcher.enabled,
      };
      return Response.json(watcher);
    }
    if (listStatus !== 200) {
      return Response.json({}, { status: listStatus });
    }
    return Response.json(body.watcher_id ? { watcher, events } : [watcher]);
  },
  { preconnect: () => undefined },
);
daemonClient.setConfig({ fetch: stubFetch });

beforeEach(() => {
  watcher = makeWatcher();
  events = [makeWatcherEvent()];
  listStatus = 200;
  updateStatus = 200;
  updates = [];
});
afterEach(cleanup);
afterAll(() => {
  daemonClient.setConfig({ fetch: realFetch });
});

function Harness() {
  const { watchers, update } = useWatchers("asst-1");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = watchers.find((w) => w.id === selectedId);
  return (
    <>
      <p>{`${watchers.length} watchers`}</p>
      {selected ? (
        <WatcherDetailPanel
          assistantId="asst-1"
          watcher={selected}
          update={update}
          onClose={() => setSelectedId(null)}
        />
      ) : (
        <WatchersSection
          watchers={watchers}
          selectedWatcherId={selectedId}
          onSelect={setSelectedId}
          onToggle={(id, enabled) =>
            update.mutate({ id, changes: { enabled } })
          }
        />
      )}
    </>
  );
}

function renderWatchers() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Harness />
    </QueryClientProvider>,
  );
}

async function openWatcher() {
  renderWatchers();
  fireEvent.click(await screen.findByText("Inbox triage"));
  await screen.findByText("Recent events");
}

describe("watchers", () => {
  test("pausing from the list turns the watcher off", async () => {
    renderWatchers();
    const toggle = await screen.findByRole("switch", {
      name: "Toggle Inbox triage",
    });
    expect(screen.getByText("Gmail")).toBeTruthy();

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("false"),
    );
    expect(updates).toEqual([{ watcher_id: "watcher-1", enabled: false }]);
  });

  test("an assistant that refuses the request shows no watchers", async () => {
    listStatus = 403;
    renderWatchers();
    expect(await screen.findByText("0 watchers")).toBeTruthy();
    expect(screen.queryByText("Inbox triage")).toBeNull();
  });

  test("events show what happened to them, and why one failed", async () => {
    events = [
      makeWatcherEvent({ id: "done", summary: "done event" }),
      makeWatcherEvent({
        id: "retry",
        summary: "retry event",
        disposition: "pending",
        attempts: 1,
        retryAt: Date.UTC(2026, 0, 1, 9, 6),
        llmAction: "provider is down",
      }),
      makeWatcherEvent({
        id: "lost",
        summary: "lost event",
        disposition: "error",
        llmAction: "timed out",
      }),
    ];
    await openWatcher();

    await screen.findByText("done event");
    expect(screen.getByText("Processed")).toBeTruthy();
    expect(screen.getByText("Retrying")).toBeTruthy();
    expect(screen.getByText("provider is down")).toBeTruthy();
    expect(screen.getByText(/^Next try: /)).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("timed out")).toBeTruthy();
  });

  test("a watcher whose last check failed says why", async () => {
    watcher = makeWatcher({ enabled: false, lastError: "401 unauthorized" });
    await openWatcher();
    expect(screen.getByText("The last check failed")).toBeTruthy();
    expect(screen.getByText("401 unauthorized")).toBeTruthy();
  });

  test("edited instructions are saved, and the save bar goes away", async () => {
    await openWatcher();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Instructions"), {
      target: { value: "Only tell me about refunds." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.queryAllByRole("button", { name: "Save" }).length).toBe(0),
    );
    expect(updates).toEqual([
      {
        watcher_id: "watcher-1",
        name: "Inbox triage",
        action_prompt: "Only tell me about refunds.",
      },
    ]);
    expect(
      screen.getByDisplayValue("Only tell me about refunds."),
    ).toBeTruthy();
  });

  test("a failed save keeps the edit; empty instructions can't be saved", async () => {
    updateStatus = 500;
    await openWatcher();
    const field = screen.getByLabelText("Instructions");

    fireEvent.change(field, { target: { value: "  " } });
    expect(
      screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
    ).toBe(true);

    fireEvent.change(field, { target: { value: "New text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updates).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(screen.getByDisplayValue("New text")).toBeTruthy();
  });
});
