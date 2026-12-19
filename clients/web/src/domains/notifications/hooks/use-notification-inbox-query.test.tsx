import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";

import { client } from "@/generated/daemon/client.gen";
import { useNotificationInboxQuery } from "./use-notification-inbox-query";

const original = client.getConfig();
afterEach(() => {
  cleanup();
  client.setConfig(original);
});

test.each([true, false])(
  "inbox selects one action endpoint (legacy daemon %s)",
  async (legacy) => {
    const calls: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      async (input) => {
        const req = new Request(input);
        const path = new URL(req.url).pathname;
        calls.push(req.method + " " + path);
        if (
          req.method === "POST" ||
          (legacy && path.endsWith("/notifications/inbox"))
        ) {
          return Response.json({ error: "missing" }, { status: 404 });
        }
        return Response.json({ items: [], updatedAt: "2026-05-01T00:00:00Z" });
      },
    );
    const cache = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    try {
      client.setConfig({
        baseUrl: "https://example.test",
        fetch: globalThis.fetch,
      });
      const { result } = renderHook(() => useNotificationInboxQuery("a"), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={cache}>{children}</QueryClientProvider>
        ),
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data?.legacy).toBe(legacy);
      await expect(
        result.current.triggerAction.mutateAsync({
          itemId: "n",
          actionId: "open",
        }),
      ).rejects.toBeDefined();
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
        "POST /v1/assistants/a/" +
          (legacy ? "home/feed" : "notifications/inbox") +
          "/n/actions/open",
      ]);
    } finally {
      fetchSpy.mockRestore();
      cache.clear();
    }
  },
);
