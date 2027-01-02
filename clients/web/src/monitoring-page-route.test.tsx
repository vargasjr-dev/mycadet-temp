/**
 * Settings → Monitoring over the real query hook, with the assistant stubbed at
 * the daemon client's `fetch`.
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
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";

import { client as daemonClient } from "@/generated/daemon/client.gen";
import type { ToolActivity } from "@/domains/settings/activity/use-tool-activity";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

import { MonitoringPage } from "./monitoring-page-route";

function makeActivity(overrides: Partial<ToolActivity> = {}): ToolActivity {
  return {
    id: "inv-1",
    conversationId: "conv-1",
    conversationTitle: "Plan the trip",
    toolName: "bash",
    input: '{"command":"ls -la"}',
    result: "total 0",
    outcome: "ran",
    riskLevel: "Low",
    durationMs: 120,
    createdAt: Date.now() - 60_000,
    model: null,
    ...overrides,
  };
}

let pages: Record<string, { invocations: ToolActivity[]; next: string | null }>;
let status = 200;
let queries: URLSearchParams[] = [];

const realFetch = daemonClient.getConfig().fetch;
daemonClient.setConfig({
  fetch: Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      queries.push(url.searchParams);
      if (status !== 200) {
        return Response.json({}, { status });
      }
      const before = url.searchParams.get("before") ?? "";
      const page = pages[before] ?? { invocations: [], next: null };
      const outcome = url.searchParams.get("outcome");
      return Response.json({
        invocations: page.invocations.filter(
          (row) => !outcome || row.outcome === outcome,
        ),
        nextCursor: page.next,
        ...(before ? {} : { toolNames: ["bash", "web_fetch"] }),
      });
    },
    { preconnect: () => undefined },
  ),
});
afterAll(() => {
  daemonClient.setConfig({ fetch: realFetch });
});

beforeEach(() => {
  pages = {
    "": {
      invocations: [
        makeActivity(),
        makeActivity({
          id: "inv-2",
          toolName: "web_fetch",
          outcome: "blocked",
          result: "denied",
          conversationTitle: null,
        }),
      ],
      next: "1:inv-2",
    },
    "1:inv-2": {
      invocations: [makeActivity({ id: "inv-3", outcome: "failed" })],
      next: null,
    },
  };
  status = 200;
  queries = [];
  useResolvedAssistantStore.getState().setAssistantId("asst-1");
});
afterEach(cleanup);

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <MonitoringPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("MonitoringPage", () => {
  test("lists tool calls with their outcome and conversation", async () => {
    renderPage();
    expect(await screen.findByText("bash")).toBeTruthy();
    expect(screen.getByText("web_fetch")).toBeTruthy();
    expect(screen.getByText("Blocked")).toBeTruthy();
    expect(screen.getByText(/Plan the trip/)).toBeTruthy();
    expect(screen.getByText(/Untitled conversation/)).toBeTruthy();
  });

  test("a row opens to show its input and result", async () => {
    renderPage();
    await userEvent.click(await screen.findByText("bash"));
    expect(await screen.findByText(/"command": "ls -la"/)).toBeTruthy();
    expect(screen.getByText("total 0")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open conversation" })
        .getAttribute("href"),
    ).toContain("conv-1");
  });

  test("opens one conversation's tool history and returns to all conversations", async () => {
    renderPage();
    await userEvent.click(await screen.findByText("bash"));
    await userEvent.click(
      screen.getByRole("link", { name: "Tool calls in this conversation" }),
    );
    await waitFor(() =>
      expect(queries.at(-1)?.get("conversationId")).toBe("conv-1"),
    );
    await userEvent.click(
      screen.getByRole("link", { name: "All conversations" }),
    );
    await waitFor(() =>
      expect(queries.at(-1)?.has("conversationId")).toBe(false),
    );
  });

  test("load more fetches the next page with the cursor", async () => {
    renderPage();
    await userEvent.click(
      await screen.findByRole("button", { name: "Load more" }),
    );
    await waitFor(() => expect(screen.getByText("Failed")).toBeTruthy());
    expect(queries.at(-1)?.get("before")).toBe("1:inv-2");
    expect(screen.queryAllByRole("button", { name: "Load more" }).length).toBe(
      0,
    );
  });

  test("an assistant that refuses the request gets an explanation", async () => {
    status = 403;
    renderPage();
    expect(
      await screen.findByText(/Your assistant may need an update/),
    ).toBeTruthy();
  });

  test("no calls at all says so", async () => {
    pages = { "": { invocations: [], next: null } };
    renderPage();
    expect(
      await screen.findByText("Your assistant hasn't used any tools yet."),
    ).toBeTruthy();
  });
});
