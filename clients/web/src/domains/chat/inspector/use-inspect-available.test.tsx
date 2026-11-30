/**
 * Tests for the Inspect-availability gate.
 *
 * Strategy: bun:test runs without a DOM, so the hook renders through a
 * probe component via `renderToStaticMarkup`. The generated
 * `configGetOptions` is mocked to serve a fixed query key whose data the
 * tests prime directly on the QueryClient — a cache hit renders
 * synchronously, so no async settling is needed.
 */

import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

let assistantIdStub: string = "asst-1";

// Fixed query key the mocked options hand out; tests prime it with
// `setQueryData` so the hook sees the config on its first render.
const CONFIG_TEST_KEY = ["configGet", "test"];

mock.module("@/assistant/use-active-assistant-id", () => ({
  useActiveAssistantId: () => assistantIdStub,
}));

mock.module("@/generated/daemon/@tanstack/react-query.gen", () => ({
  configGetOptions: () => ({
    queryKey: CONFIG_TEST_KEY,
    queryFn: () => Promise.resolve(undefined),
  }),
}));

const { useInspectAvailable } = await import("./use-inspect-available");

function renderInspectAvailable(config: unknown): boolean {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (config !== undefined) {
    client.setQueryData(CONFIG_TEST_KEY, config);
  }
  function Probe(): string {
    return useInspectAvailable() ? "available" : "hidden";
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  ).includes("available");
}

describe("useInspectAvailable", () => {
  test("hides when llm request logging is explicitly disabled", () => {
    expect(
      renderInspectAvailable({
        llmRequestLogs: { enabled: false, readSource: "local" },
      }),
    ).toBe(false);
  });

  test("shows when logging is enabled", () => {
    expect(
      renderInspectAvailable({
        llmRequestLogs: { enabled: true, readSource: "local" },
      }),
    ).toBe(true);
  });

  test("shows while the config has not loaded yet (default-open)", () => {
    expect(renderInspectAvailable(undefined)).toBe(true);
  });

  test("shows when the config omits the llmRequestLogs block entirely", () => {
    expect(renderInspectAvailable({ conversations: {} })).toBe(true);
  });

  test("shows before an assistant id is resolved (query never fired)", () => {
    assistantIdStub = "";
    try {
      // Nothing primed: pre-resolution no config fetch has ever run, so
      // the cache is empty and the gate defaults open.
      expect(renderInspectAvailable(undefined)).toBe(true);
    } finally {
      assistantIdStub = "asst-1";
    }
  });
});
