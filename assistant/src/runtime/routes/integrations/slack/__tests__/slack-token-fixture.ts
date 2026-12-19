import { afterEach, beforeEach, mock, spyOn } from "bun:test";

import { fetchMock } from "../../../../../__tests__/helpers/fetch-mock.js";
import { useMemorySecureKeyMap } from "../../../../../__tests__/helpers/secure-keys.js";
import * as oauth from "../../../../../oauth/oauth-store.js";
import { credentialKey } from "../../../../../security/credential-key.js";
type CapturedRequest = {
  url: string;
  method: string;
  authorization: string | null;
};

function fakeSlackResponse(url: string): Record<string, unknown> {
  if (url.includes("/conversations.list")) {
    return { ok: true, channels: [], response_metadata: { next_cursor: "" } };
  }
  if (url.includes("/chat.postMessage")) {
    return { ok: true, ts: "1700000000.000100", channel: "C123" };
  }
  return { ok: true };
}

export const BOT_TOKEN = "xoxb-test-bot-token";
export function useSlackTokenFixture() {
  const keys = useMemorySecureKeyMap();
  const captured: CapturedRequest[] = [];
  const originalFetch = globalThis.fetch;
  function storeTokens(includeUser = true) {
    keys.set(credentialKey("slack_channel", "bot_token"), BOT_TOKEN);
    if (includeUser) {
      keys.set(
        credentialKey("slack_channel", "user_token"),
        "xoxp-test-user-token",
      );
    }
  }
  beforeEach(() => {
    captured.length = 0;
    keys.clear();
    spyOn(oauth, "getConnectionByProvider").mockReturnValue(undefined);
    globalThis.fetch = fetchMock(
      async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers ?? {});
        captured.push({
          url,
          method,
          authorization: headers.get("authorization"),
        });

        return new Response(JSON.stringify(fakeSlackResponse(url)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    mock.restore();
  });
  return { captured, storeTokens };
}
