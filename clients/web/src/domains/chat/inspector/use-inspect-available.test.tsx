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

// Spread the real module into the mock: `mock.module` is process-wide, so
// a namespace holding only `configGetOptions` would starve sibling suites
// that load the real generated client's other exports.
import * as generatedClient from "@/generated/daemon/@tanstack/react-query.gen";

const CONFIG_TEST_KEY = ["configGet", "test"];

mock.module("@/assistant/use-active-assistant-id", () => ({
  useActiveAssistantId: () => "asst-1",
}));

mock.module("@/generated/daemon/@tanstack/react-query.gen", () => ({
  ...generatedClient,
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

  test("hides while the config has not loaded yet (default-closed)", () => {
    expect(renderInspectAvailable(undefined)).toBe(false);
  });

  test("hides when the config omits the llmRequestLogs block entirely", () => {
    expect(renderInspectAvailable({ conversations: {} })).toBe(false);
  });

  test("hides when the config fetch fails (query error)", () => {
    expect(renderInspectAvailable(null)).toBe(false);
  });
});
