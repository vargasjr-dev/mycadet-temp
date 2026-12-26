import { beforeEach, describe, expect, test } from "bun:test";

import { useOAuthConnections } from "../../../__tests__/helpers/oauth-connections.js";
import { seedSlackOAuth } from "../../../__tests__/helpers/slack-oauth.js";
import {
  type HttpRequestRecord,
  mockHttp,
} from "../../../__tests__/requests-mock.js";
import {
  backfillDm,
  backfillThread,
  backfillThreadWindow,
  backfillThreadWindowPage,
} from "./backfill.js";

const { seedProvider } = useOAuthConnections();
beforeEach(() => {
  seedProvider("slack", "https://slack.com/api");
});
const thread = "1700000000.000100";
const reply = {
  type: "message",
  ts: "1700000000.000200",
  thread_ts: thread,
  text: "hello",
  user: "U1",
};
function slack(
  body: unknown = { ok: true, has_more: false, messages: [reply] },
) {
  const requests: HttpRequestRecord[] = [];
  mockHttp().on("slack.com", (r) => {
    if (r.url.includes("users.info")) {
      return Response.json({ ok: true, user: { id: "U1", name: "Alice" } });
    }
    requests.push(r);
    if (body instanceof Error) {
      throw body;
    }
    return body instanceof Response ? body : Response.json(body);
  });
  return requests;
}
for (const [endpoint, load] of [
  ["history", (account?: string) => backfillDm("D123", { account })],
  [
    "replies",
    (account?: string) => backfillThread("C123", thread, { account }),
  ],
] as const) {
  describe(endpoint, () => {
    test("requests the latest 50 messages with the selected account", async () => {
      await seedSlackOAuth("first", "xoxp-first");
      await seedSlackOAuth("second", "xoxp-second");
      const requests = slack();
      const messages = await load("second");
      expect(requests).toHaveLength(1);
      expect(requests[0].headers.authorization).toBe("Bearer xoxp-second");
      const url = new URL(requests[0].url);
      expect(url.pathname).toBe("/api/conversations." + endpoint);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        channel: endpoint === "history" ? "D123" : "C123",
        limit: "50",
        ...(endpoint === "history" ? {} : { ts: thread }),
      });
      expect(messages).toMatchObject([{ id: reply.ts, text: "hello" }]);
    });
    test("returns no messages without credentials", async () => {
      const requests = slack();
      expect(await load()).toEqual([]);
      expect(requests).toHaveLength(0);
    });
    test("surfaces a wrong workspace", async () => {
      await seedSlackOAuth("team", "xoxp-test");
      slack({ ok: false, error: "channel_not_found" });
      await expect(load()).rejects.toThrow(/channel_not_found/);
    });
    for (const [name, failure] of [
      ["timeout", new Error("ETIMEDOUT")],
      ["unauthorized", new Response(null, { status: 401 })],
      ["Slack error", { ok: false, error: "not_in_channel" }],
    ] as const) {
      test("returns no messages on " + name, async () => {
        await seedSlackOAuth("team", "xoxp-test");
        const requests = slack(failure);
        expect(await load()).toEqual([]);
        expect(requests.length).toBeGreaterThan(0);
      });
    }
  });
}
test("passes a DM cursor and limit", async () => {
  await seedSlackOAuth("team", "xoxp-test");
  const requests = slack();
  await backfillDm("D123", { limit: 25, before: thread });
  expect(
    Object.fromEntries(new URL(requests[0].url).searchParams),
  ).toMatchObject({ limit: "25", latest: thread });
});
test("passes a thread window and limit", async () => {
  await seedSlackOAuth("team", "xoxp-test");
  const requests = slack();
  await backfillThreadWindow("C123", thread, {
    limit: 10,
    after: thread,
    before: reply.ts,
  });
  expect(
    Object.fromEntries(new URL(requests[0].url).searchParams),
  ).toMatchObject({ limit: "10", latest: reply.ts, oldest: thread });
});
test("returns the cursor for the next page", async () => {
  await seedSlackOAuth("team", "xoxp-test");
  slack({
    ok: true,
    messages: [reply],
    has_more: true,
    response_metadata: { next_cursor: "next" },
  });
  expect(await backfillThreadWindowPage("C123", thread, {})).toMatchObject({
    messages: [{ id: reply.ts }],
    hasMore: true,
    nextCursor: "next",
  });
});
