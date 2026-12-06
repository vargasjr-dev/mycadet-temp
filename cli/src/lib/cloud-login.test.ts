import { describe, expect, spyOn, test } from "bun:test";

import * as openBrowserModule from "./open-browser.js";
import { deviceFlowLogin } from "./cloud-login.js";

const REQUEST_BODY = {
  request_id: "a".repeat(64),
  poll_secret: "b".repeat(64),
  verification_uri: "https://cloud.example.com/account/cli?request=" + "a".repeat(64),
  user_code: "AAAAAAAA",
  interval: 1,
};

function fetchStub(
  pollResponses: Array<{ status: number; body?: unknown }>,
): (input: string | URL | Request) => Promise<Response> {
  let polls = 0;
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/auth/cli/start")) {
      return Response.json(REQUEST_BODY, { status: 200 });
    }
    if (url.endsWith("/auth/cli/poll")) {
      const next = pollResponses[Math.min(polls, pollResponses.length - 1)];
      polls++;
      return Response.json(next.body ?? { status: "pending" }, {
        status: next.status,
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

describe("deviceFlowLogin", () => {
  test("opens the hosted landing page and polls until the code is approved", async () => {
    const opened: string[] = [];
    const restoreOpen = spyOn(openBrowserModule, "openBrowser").mockImplementation(
      async (url: string) => {
        opened.push(url);
      },
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchStub([
      { status: 202 },
      { status: 200, body: { session_token: "sess-token" } },
    ]) as typeof fetch;
    try {
      const token = await deviceFlowLogin();
      expect(token).toBe("sess-token");
      expect(opened).toEqual([REQUEST_BODY.verification_uri]);
    } finally {
      restoreOpen.mockRestore();
      globalThis.fetch = realFetch;
    }
  });

  test("surfaces an expired approval instead of hanging", async () => {
    const restoreOpen = spyOn(openBrowserModule, "openBrowser").mockImplementation(
      async () => {},
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchStub([{ status: 410 }]) as typeof fetch;
    try {
      let error: string | null = null;
      try {
        await deviceFlowLogin();
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      expect(error).toContain("expired");
    } finally {
      restoreOpen.mockRestore();
      globalThis.fetch = realFetch;
    }
  });
});
