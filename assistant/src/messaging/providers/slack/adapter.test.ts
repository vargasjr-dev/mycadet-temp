import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { OAuthConnection } from "../../../oauth/connection.js";
import { credentialKey } from "../../../security/credential-key.js";

let hasOAuthConnection = false;
const BOT_TOKEN = "xoxb-BOT";

const getSecureKeyAsyncMock = mock(
  async (_key: string): Promise<string | null> => null,
);
mock.module("../../../security/secure-keys.js", () => ({
  getSecureKeyAsync: getSecureKeyAsyncMock,
}));

const OAUTH_FALLBACK_SENTINEL = "OAUTH_FALLBACK_NOT_STUBBED";
const resolveOAuthConnectionMock = mock(
  async (
    _provider: string,
    _opts?: { account?: string },
  ): Promise<OAuthConnection> => {
    throw new Error(OAUTH_FALLBACK_SENTINEL);
  },
);
mock.module("../../../oauth/connection-resolver.js", () => ({
  resolveOAuthConnection: resolveOAuthConnectionMock,
}));
// Spread rather than list: a partial factory silently drops whatever the
// module under test imports next, and `resolveSlackAuth` reaching
// `getConnectionByProvider` is what surfaced that here as a real query
// against a database this suite never built.
const actualOauthStore = await import("../../../oauth/oauth-store.js");
mock.module("../../../oauth/oauth-store.js", () => ({
  ...actualOauthStore,
  getConnectionByProvider: () =>
    hasOAuthConnection ? { id: "conn-oauth" } : undefined,
  isProviderConnected: async () => false,
}));

const findContactChannelMock = mock((): unknown => undefined);
const upsertContactChannelMock = mock(() => {});
mock.module("../../../contacts/contact-store.js", () => ({
  findContactChannel: findContactChannelMock,
}));
mock.module("../../../contacts/contacts-write.js", () => ({
  upsertContactChannel: upsertContactChannelMock,
}));

import {
  __resetSlackMentionCachesForTests,
  resolveSlackBotUserId,
  slackProvider,
  withSlackBotToken,
} from "./adapter.js";

const originalFetch = globalThis.fetch;
let userInfoCalls: string[] = [];
let channelInfoCalls: string[] = [];
let botsInfoCalls: string[] = [];

function installFetchStub() {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers = new Headers(init?.headers ?? {});
      expect(headers.get("authorization")).toBe(`Bearer ${BOT_TOKEN}`);

      return new Response(JSON.stringify(fakeSlackResponse(url)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    { preconnect: fetch.preconnect },
  );
}

function fakeSlackResponse(url: string): Record<string, unknown> {
  const parsed = new URL(url);
  const method = parsed.pathname.split("/").at(-1);

  if (method === "conversations.info") {
    const channelId = parsed.searchParams.get("channel") ?? "";
    channelInfoCalls.push(channelId);
    if (channelId === "CPRODMODELS1") {
      return {
        ok: true,
        channel: { id: "CPRODMODELS1", name: "prod-models" },
      };
    }
    return { ok: false, error: "channel_not_found" };
  }

  if (method === "conversations.history") {
    if (parsed.searchParams.get("channel") === "C_CHANNEL_MENTIONS") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            ts: "1700000009.001000",
            user: "USENDER",
            text: "post in <#CPRODMODELS1> and <#COTHER1|other-name> please",
          },
        ],
      };
    }

    if (parsed.searchParams.get("channel") === "C_PRIVATE_MENTION") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            ts: "1700000010.001100",
            user: "USENDER",
            text: "see <#CINVISIBLE1> for details",
          },
        ],
      };
    }

    if (parsed.searchParams.get("channel") === "C_USERINFO_FAIL") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            ts: "1700000006.000700",
            user: "UMISSING",
            text: "Fallback sender message",
          },
        ],
      };
    }

    if (parsed.searchParams.get("channel") === "C_USERINFO_RETRY") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            ts: "1700000007.000800",
            user: "URETRY",
            text: "Retry sender message",
          },
        ],
      };
    }

    if (parsed.searchParams.get("channel") === "C_TIMEZONE_CACHE") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            ts: "1700000004.000500",
            user: "USENDER",
            text: "First timezone-bearing message",
          },
          {
            type: "message",
            ts: "1700000005.000600",
            user: "USENDER",
            text: "Second timezone-bearing message",
          },
        ],
      };
    }

    if (parsed.searchParams.get("channel") === "C_FLAKY_BOT_HISTORY") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            subtype: "bot_message",
            ts: "1700000004.000100",
            bot_id: "B_FLAKY",
            text: "first alert",
          },
          {
            type: "message",
            subtype: "bot_message",
            ts: "1700000004.000200",
            bot_id: "B_FLAKY",
            text: "second alert",
          },
        ],
      };
    }

    if (parsed.searchParams.get("channel") === "C_BOT_HISTORY") {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            type: "message",
            subtype: "bot_message",
            ts: "1700000003.000400",
            bot_id: "B_ASSISTANT",
            text: "",
            attachments: [
              {
                fallback: "notify-web failure",
                pretext: "notify-web failure by <@ULEO>",
                title: "CI Main Web",
                title_link: "https://example.com/actions/runs/1",
              },
            ],
          },
          {
            type: "message",
            subtype: "bot_message",
            ts: "1700000003.000500",
            bot_id: "B_WEBHOOK",
            username: "Deploy Webhook",
            text: "",
            blocks: [
              {
                type: "section",
                text: { type: "mrkdwn", text: "Deploy finished" },
              },
              {
                type: "context",
                elements: [{ type: "mrkdwn", text: "took 42s" }],
              },
            ],
          },
          {
            type: "message",
            subtype: "bot_message",
            ts: "1700000003.000600",
            bot_id: "B_ASSISTANT",
            text: "Bot-authored history",
          },
        ],
      };
    }

    return {
      ok: true,
      has_more: false,
      messages: [
        {
          type: "message",
          ts: "1700000000.000100",
          user: "USENDER",
          text: "History for <@ULEO> and <@UMISSING>",
          thread_ts: "1700000000.000100",
          reply_count: 2,
          reactions: [{ name: "eyes", count: 1, users: ["ULEO"] }],
        },
      ],
    };
  }

  if (method === "conversations.replies") {
    return {
      ok: true,
      has_more: false,
      messages: [
        {
          type: "message",
          ts: "1700000001.000200",
          user: "UTHREAD",
          text: "Thread follow-up for <@ULEO>",
          thread_ts: "1700000000.000100",
        },
      ],
    };
  }

  if (method === "search.messages") {
    return {
      ok: true,
      messages: {
        total: 1,
        matches: [
          {
            iid: "search-1",
            ts: "1700000002.000300",
            text: "Search result for <@ULEO> and <@UMISSING>",
            user: "USENDER",
            username: "sender",
            channel: { id: "C_HISTORY", name: "history" },
            permalink:
              "https://example.slack.com/archives/C_HISTORY/p1700000002000300",
            thread_ts: "1700000000.000100",
          },
        ],
        paging: { count: 20, total: 1, page: 1, pages: 1 },
      },
    };
  }

  if (method === "users.info") {
    const userId = parsed.searchParams.get("user") ?? "";
    userInfoCalls.push(userId);
    return fakeUserInfoResponse(userId);
  }

  if (method === "bots.info") {
    const botId = parsed.searchParams.get("bot") ?? "";
    botsInfoCalls.push(botId);
    if (botId === "B_ASSISTANT") {
      return { ok: true, bot: { id: "B_ASSISTANT", name: "CI Notifier" } };
    }
    // An unmapped transient failure: thrown immediately (no in-transport
    // retry, unlike rate limits) and evicted from the cross-batch cache.
    if (botId === "B_FLAKY") {
      return { ok: false, error: "fatal_error" };
    }
    return { ok: false, error: "bot_not_found" };
  }

  return { ok: true };
}

function fakeUserInfoResponse(userId: string): Record<string, unknown> {
  if (userId === "ULEO") {
    return {
      ok: true,
      user: {
        id: "ULEO",
        name: "leo",
        profile: { display_name: "Leo" },
      },
    };
  }

  if (userId === "USENDER") {
    return {
      ok: true,
      user: {
        id: "USENDER",
        name: "sender",
        tz: "America/New_York",
        tz_label: "Eastern Time",
        tz_offset: -18000,
        profile: { display_name: "Sender" },
      },
    };
  }

  if (userId === "UTHREAD") {
    return {
      ok: true,
      user: {
        id: "UTHREAD",
        name: "thread_sender",
        profile: { display_name: "Thread Sender" },
      },
    };
  }

  if (userId === "URETRY") {
    const retryCalls = userInfoCalls.filter((call) => call === userId).length;
    if (retryCalls === 1) {
      return { ok: false, error: "temporarily_unavailable" };
    }
    return {
      ok: true,
      user: {
        id: "URETRY",
        name: "retry_sender",
        tz: "America/Chicago",
        tz_label: "Central Time",
        tz_offset: -21600,
        profile: { display_name: "Retry Sender" },
      },
    };
  }

  return { ok: false, error: "user_not_found" };
}

function makeOAuthConnection(
  id: string,
  accountInfo: string,
  displayName: string,
  timezone: string,
  timezoneLabel: string,
  timezoneOffsetSeconds: number,
): OAuthConnection {
  return {
    id,
    provider: "slack",
    accountInfo,
    request: async (req) => {
      if (req.path === "/conversations.history") {
        return {
          status: 200,
          headers: {},
          body: {
            ok: true,
            has_more: false,
            messages: [
              {
                type: "message",
                ts: "1700000008.000900",
                user: "USAME",
                text: "Account scoped sender",
              },
            ],
          },
        };
      }
      if (req.path === "/users.info") {
        const userId = req.query?.user;
        userInfoCalls.push(`${id}:${userId}`);
        return {
          status: 200,
          headers: {},
          body: {
            ok: true,
            user: {
              id: "USAME",
              name: displayName.toLowerCase().replaceAll(" ", "_"),
              tz: timezone,
              tz_label: timezoneLabel,
              tz_offset: timezoneOffsetSeconds,
              profile: { display_name: displayName },
            },
          },
        };
      }
      return {
        status: 200,
        headers: {},
        body: { ok: true },
      };
    },
    withToken: async <T>(_fn: (token: string) => Promise<T>): Promise<T> => {
      throw new Error("withToken was not expected");
    },
  };
}

describe("Slack adapter mention rendering", () => {
  beforeEach(async () => {
    __resetSlackMentionCachesForTests();
    userInfoCalls = [];
    channelInfoCalls = [];
    botsInfoCalls = [];
    getSecureKeyAsyncMock.mockReset();
    getSecureKeyAsyncMock.mockImplementation(async (key: string) => {
      if (key === credentialKey("slack_channel", "bot_token")) {
        return BOT_TOKEN;
      }
      return null;
    });
    findContactChannelMock.mockClear();
    upsertContactChannelMock.mockClear();
    installFetchStub();
    await slackProvider.resolveConnection!();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("getHistory renders Slack user mentions for model-facing text without changing sender identity", async () => {
    const messages = await slackProvider.getHistory(undefined, "C_HISTORY");

    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe("History for @Leo and @unknown-user");
    expect(messages[0].sender).toEqual({ id: "USENDER", name: "Sender" });
    expect(messages[0].threadId).toBe("1700000000.000100");
    expect(messages[0].replyCount).toBe(2);
    expect(messages[0].reactions).toEqual([{ name: "eyes", count: 1 }]);
  });

  test("getHistory resolves bot sender names and attachment/block content for bot-authored Slack messages", async () => {
    const messages = await slackProvider.getHistory(undefined, "C_BOT_HISTORY");

    expect(messages).toHaveLength(3);

    // bot_id-only row: name via bots.info, content from the attachment
    // (mention tokens inside it render like ordinary message text).
    expect(messages[0].sender).toEqual({
      id: "B_ASSISTANT",
      name: "CI Notifier",
    });
    expect(messages[0].text).toBe(
      "notify-web failure by @Leo\nCI Main Web (https://example.com/actions/runs/1)",
    );
    expect(messages[0].metadata).toEqual({
      isBot: true,
      slackBotId: "B_ASSISTANT",
    });

    // username-bearing row: named without a bots.info round trip, content
    // from Block Kit blocks.
    expect(messages[1].sender).toEqual({
      id: "B_WEBHOOK",
      name: "Deploy Webhook",
    });
    expect(messages[1].text).toBe("Deploy finished\ntook 42s");
    expect(botsInfoCalls).not.toContain("B_WEBHOOK");

    // Plain text row from the same bot: bots.info was resolved once, cached.
    expect(messages[2].sender).toEqual({
      id: "B_ASSISTANT",
      name: "CI Notifier",
    });
    expect(messages[2].text).toBe("Bot-authored history");
    expect(
      botsInfoCalls.filter((botId) => botId === "B_ASSISTANT"),
    ).toHaveLength(1);
  });

  test("a transient bots.info failure is attempted once per batch and falls back to the bot id", async () => {
    const messages = await slackProvider.getHistory(
      undefined,
      "C_FLAKY_BOT_HISTORY",
    );

    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.sender)).toEqual([
      { id: "B_FLAKY", name: "B_FLAKY" },
      { id: "B_FLAKY", name: "B_FLAKY" },
    ]);
    // The transient failure is evicted from the cross-batch cache (so a later
    // page retries), but within one page the batch memo pins the first
    // attempt: two rows from the same bot cost one bots.info call.
    expect(botsInfoCalls.filter((botId) => botId === "B_FLAKY")).toHaveLength(
      1,
    );
  });

  test("getHistory caches Slack user info and maps timezone metadata", async () => {
    const messages = await slackProvider.getHistory(
      undefined,
      "C_TIMEZONE_CACHE",
    );

    expect(messages).toHaveLength(2);
    expect(userInfoCalls.filter((userId) => userId === "USENDER")).toHaveLength(
      1,
    );
    expect(messages.map((message) => message.sender)).toEqual([
      { id: "USENDER", name: "Sender" },
      { id: "USENDER", name: "Sender" },
    ]);
    expect(messages.map((message) => message.metadata)).toEqual([
      {
        actorTimezone: "America/New_York",
        actorTimezoneLabel: "Eastern Time",
        actorTimezoneOffsetSeconds: -18000,
      },
      {
        actorTimezone: "America/New_York",
        actorTimezoneLabel: "Eastern Time",
        actorTimezoneOffsetSeconds: -18000,
      },
    ]);
  });

  test("getHistory prefers contact display names while still fetching Slack timezone facts", async () => {
    findContactChannelMock.mockImplementationOnce(() => ({
      contact: { displayName: "Saved Sender" },
    }));

    const messages = await slackProvider.getHistory(
      undefined,
      "C_TIMEZONE_CACHE",
    );

    expect(userInfoCalls.filter((userId) => userId === "USENDER")).toHaveLength(
      1,
    );
    expect(messages[0].sender).toEqual({
      id: "USENDER",
      name: "Saved Sender",
    });
    expect(messages[0].metadata).toEqual({
      actorTimezone: "America/New_York",
      actorTimezoneLabel: "Eastern Time",
      actorTimezoneOffsetSeconds: -18000,
    });
  });

  test("getHistory caches fallback user info for permanent users.info failures", async () => {
    const firstMessages = await slackProvider.getHistory(
      undefined,
      "C_USERINFO_FAIL",
    );
    const secondMessages = await slackProvider.getHistory(
      undefined,
      "C_USERINFO_FAIL",
    );

    expect(firstMessages).toHaveLength(1);
    expect(secondMessages).toHaveLength(1);
    expect(
      userInfoCalls.filter((userId) => userId === "UMISSING"),
    ).toHaveLength(1);
    expect(firstMessages[0].sender).toEqual({
      id: "UMISSING",
      name: "UMISSING",
    });
    expect(secondMessages[0].sender).toEqual({
      id: "UMISSING",
      name: "UMISSING",
    });
    expect(firstMessages[0].metadata).toBeUndefined();
    expect(secondMessages[0].metadata).toBeUndefined();
  });

  test("getHistory does not cache fallback user info after transient users.info failures", async () => {
    const firstMessages = await slackProvider.getHistory(
      undefined,
      "C_USERINFO_RETRY",
    );
    const secondMessages = await slackProvider.getHistory(
      undefined,
      "C_USERINFO_RETRY",
    );

    expect(userInfoCalls.filter((userId) => userId === "URETRY")).toHaveLength(
      2,
    );
    expect(firstMessages[0].sender).toEqual({
      id: "URETRY",
      name: "URETRY",
    });
    expect(firstMessages[0].metadata).toBeUndefined();
    expect(secondMessages[0].sender).toEqual({
      id: "URETRY",
      name: "Retry Sender",
    });
    expect(secondMessages[0].metadata).toEqual({
      actorTimezone: "America/Chicago",
      actorTimezoneLabel: "Central Time",
      actorTimezoneOffsetSeconds: -21600,
    });
  });

  test("getHistory scopes Slack user info cache by OAuth connection", async () => {
    const workspaceA = makeOAuthConnection(
      "conn-workspace-a",
      "workspace-a",
      "Workspace A Sender",
      "America/Los_Angeles",
      "Pacific Time",
      -28800,
    );
    const workspaceB = makeOAuthConnection(
      "conn-workspace-b",
      "workspace-b",
      "Workspace B Sender",
      "Europe/London",
      "Greenwich Mean Time",
      0,
    );

    const messagesA = await slackProvider.getHistory(
      workspaceA,
      "C_ACCOUNT_SCOPE",
    );
    const messagesB = await slackProvider.getHistory(
      workspaceB,
      "C_ACCOUNT_SCOPE",
    );

    expect(userInfoCalls).toContain("conn-workspace-a:USAME");
    expect(userInfoCalls).toContain("conn-workspace-b:USAME");
    expect(messagesA[0].sender).toEqual({
      id: "USAME",
      name: "Workspace A Sender",
    });
    expect(messagesA[0].metadata).toEqual({
      actorTimezone: "America/Los_Angeles",
      actorTimezoneLabel: "Pacific Time",
      actorTimezoneOffsetSeconds: -28800,
    });
    expect(messagesB[0].sender).toEqual({
      id: "USAME",
      name: "Workspace B Sender",
    });
    expect(messagesB[0].metadata).toEqual({
      actorTimezone: "Europe/London",
      actorTimezoneLabel: "Greenwich Mean Time",
      actorTimezoneOffsetSeconds: 0,
    });
  });

  test("getHistory renders inline channel mentions without rebinding the message's own channel", async () => {
    // A message read from channel A that mentions channels B and C: the
    // message stays attributed to A while the inline mentions render B/C.
    const messages = await slackProvider.getHistory(
      undefined,
      "C_CHANNEL_MENTIONS",
    );

    expect(messages).toHaveLength(1);
    // Bare token resolves via conversations.info; pipe token uses its own
    // embedded label with no lookup.
    expect(messages[0].text).toBe(
      "post in #prod-models and #other-name please",
    );
    expect(messages[0].conversationId).toBe("C_CHANNEL_MENTIONS");
    expect(channelInfoCalls).toEqual(["CPRODMODELS1"]);
  });

  test("getHistory falls back to #unknown-channel for channels this auth cannot see, and caches the failure", async () => {
    const first = await slackProvider.getHistory(
      undefined,
      "C_PRIVATE_MENTION",
    );
    const second = await slackProvider.getHistory(
      undefined,
      "C_PRIVATE_MENTION",
    );

    expect(first[0].text).toBe("see #unknown-channel for details");
    expect(second[0].text).toBe("see #unknown-channel for details");
    expect(first[0].text).not.toContain("CINVISIBLE1");
    // channel_not_found is a definitive answer for this auth: one lookup,
    // not one per history read.
    expect(channelInfoCalls.filter((id) => id === "CINVISIBLE1")).toHaveLength(
      1,
    );
  });

  test("getThreadReplies renders Slack user mentions for model-facing text without changing sender identity", async () => {
    const messages = await slackProvider.getThreadReplies!(
      undefined,
      "C_HISTORY",
      "1700000000.000100",
    );

    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe("Thread follow-up for @Leo");
    expect(messages[0].sender).toEqual({
      id: "UTHREAD",
      name: "Thread Sender",
    });
    expect(messages[0].threadId).toBe("1700000000.000100");
  });

  test("search renders Slack user mentions for model-facing text", async () => {
    const result = await slackProvider.search!(undefined, "from:sender");

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].text).toBe(
      "Search result for @Leo and @unknown-user",
    );
    expect(result.messages[0].sender).toEqual({
      id: "USENDER",
      name: "sender",
    });
    expect(result.messages[0].metadata).toEqual({
      permalink:
        "https://example.slack.com/archives/C_HISTORY/p1700000002000300",
      channelName: "history",
    });
  });
});

type CapturedRequest = {
  url: string;
  method: string;
  authorization: string | null;
};

const captured: CapturedRequest[] = [];

function installTokenFetchStub() {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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

      // Craft a minimal OK Slack API envelope per endpoint so the adapter's
      // post-call mapping doesn't throw.
      const body = tokenRoutingResponse(url);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    { preconnect: fetch.preconnect },
  );
}

function tokenRoutingResponse(url: string): Record<string, unknown> {
  if (url.includes("/conversations.list")) {
    return { ok: true, channels: [], response_metadata: { next_cursor: "" } };
  }
  if (url.includes("/conversations.history")) {
    return { ok: true, messages: [], has_more: false };
  }
  if (url.includes("/conversations.mark")) {
    return { ok: true };
  }
  if (url.includes("/chat.postMessage")) {
    return { ok: true, ts: "1700000000.000100", channel: "C123" };
  }
  if (url.includes("/bots.info")) {
    const botId = new URL(url).searchParams.get("bot");
    return {
      ok: true,
      bot: {
        id: botId,
        user_id: botId === "B_ASSISTANT" ? "U_BOT" : "U_OTHER_BOT",
      },
    };
  }
  // Default envelope for any other method the adapter might call.
  return { ok: true };
}

// ── Test setup ──────────────────────────────────────────────────────────────

const USER_TOKEN = "xoxp-USER";

function makeTokenConnection(account: string, token: string): OAuthConnection {
  return {
    id: `conn-${account}`,
    provider: "slack",
    accountInfo: account,
    request: async () => ({ status: 200, headers: {}, body: { ok: true } }),
    withToken: async <T>(fn: (rawToken: string) => Promise<T>) => fn(token),
  };
}

describe("Slack adapter token routing", () => {
  beforeEach(() => {
    hasOAuthConnection = true;
    captured.length = 0;
    resolveOAuthConnectionMock.mockReset();
    resolveOAuthConnectionMock.mockImplementation(async () => {
      throw new Error(OAUTH_FALLBACK_SENTINEL);
    });
    getSecureKeyAsyncMock.mockReset();
    getSecureKeyAsyncMock.mockImplementation(async (key: string) => {
      if (key === credentialKey("slack_channel", "bot_token")) {
        return BOT_TOKEN;
      }
      return null;
    });
    installTokenFetchStub();
  });

  afterEach(() => {
    hasOAuthConnection = false;
    globalThis.fetch = originalFetch;
  });

  test("bot-token only: reads authenticate with the bot token (regression guard for pre-user-token behavior)", async () => {
    // With only a bot token stored, reads must fall back to the bot token
    // so the adapter keeps working for installs that haven't re-consented
    // the user scope. Writes are not the adapter's: they go through the
    // channel transport's senders, which always post as the bot.
    const resolved = await slackProvider.resolveConnection!();
    expect(resolved).toBeUndefined();

    // Read path: listConversations → /conversations.list must use bot token.
    await slackProvider.listConversations(undefined);
    const readCall = captured.find((c) =>
      c.url.includes("/conversations.list"),
    );
    expect(readCall).toBeDefined();
    expect(readCall!.authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  test("bot + user tokens: reads authenticate with the user token", async () => {
    // With both tokens stored, reads MUST flip to the user token so the
    // adapter can see channels the user is in but the bot isn't. Posts are
    // the transport's and come from the bot identity there.
    getSecureKeyAsyncMock.mockImplementation(async (key: string) => {
      if (key === credentialKey("slack_channel", "bot_token")) {
        return BOT_TOKEN;
      }
      if (key === credentialKey("slack_channel", "user_token")) {
        return USER_TOKEN;
      }
      return null;
    });

    const resolved = await slackProvider.resolveConnection!();
    expect(resolved).toBeUndefined();

    // Reads: listConversations → user token.
    await slackProvider.listConversations(undefined);
    const listCall = captured.find((c) =>
      c.url.includes("/conversations.list"),
    );
    expect(listCall).toBeDefined();
    expect(listCall!.authorization).toBe(`Bearer ${USER_TOKEN}`);

    // Reads: getHistory → user token.
    await slackProvider.getHistory(undefined, "C123");
    const historyCall = captured.find((c) =>
      c.url.includes("/conversations.history"),
    );
    expect(historyCall).toBeDefined();
    expect(historyCall!.authorization).toBe(`Bearer ${USER_TOKEN}`);

    // markRead → user token. conversations.mark sets the read cursor for
    // the authenticated identity, so it must use the same token whose unread
    // counts the adapter exposes.
    await slackProvider.markRead!(undefined, "C123", "1700000000.000100");
    const markCall = captured.find((c) =>
      c.url.includes("/conversations.mark"),
    );
    expect(markCall).toBeDefined();
    expect(markCall!.authorization).toBe(`Bearer ${USER_TOKEN}`);
  });

  test("user token rejected: read calls fall back to bot token and stay on it", async () => {
    // If the cached user token is revoked/expired, the next read returns
    // invalid_auth (HTTP 200 with ok:false). The adapter must retry the call
    // with the bot token and reset the read cache so subsequent reads in the
    // same session don't re-hit the failure path.
    getSecureKeyAsyncMock.mockImplementation(async (key: string) => {
      if (key === credentialKey("slack_channel", "bot_token")) {
        return BOT_TOKEN;
      }
      if (key === credentialKey("slack_channel", "user_token")) {
        return USER_TOKEN;
      }
      return null;
    });

    // Replace the default fetch stub: first user-token call to history fails
    // with invalid_auth; everything else succeeds.
    let userTokenHistoryCalls = 0;
    globalThis.fetch = Object.assign(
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
        const headers = new Headers(init?.headers ?? {});
        const auth = headers.get("authorization");
        captured.push({
          url,
          method: (init?.method ?? "GET").toUpperCase(),
          authorization: auth,
        });
        if (
          url.includes("/conversations.history") &&
          auth === `Bearer ${USER_TOKEN}`
        ) {
          userTokenHistoryCalls += 1;
          return new Response(
            JSON.stringify({ ok: false, error: "invalid_auth" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(tokenRoutingResponse(url)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: fetch.preconnect },
    );

    const resolved = await slackProvider.resolveConnection!();
    expect(resolved).toBeUndefined();

    // First read: tries user token, fails, retries with bot token.
    await slackProvider.getHistory(undefined, "C123");
    expect(userTokenHistoryCalls).toBe(1);
    const historyCalls = captured.filter((c) =>
      c.url.includes("/conversations.history"),
    );
    expect(historyCalls).toHaveLength(2);
    expect(historyCalls[0].authorization).toBe(`Bearer ${USER_TOKEN}`);
    expect(historyCalls[1].authorization).toBe(`Bearer ${BOT_TOKEN}`);

    // Subsequent read: cache reset, only bot token is used (no retry needed).
    captured.length = 0;
    await slackProvider.getHistory(undefined, "C456");
    const next = captured.filter((c) =>
      c.url.includes("/conversations.history"),
    );
    expect(next).toHaveLength(1);
    expect(next[0].authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  test("user-token only (no bot token): falls through to the OAuth path", async () => {
    // Edge case: if only a user token is stored with no bot token, we do NOT
    // have Socket Mode credentials, so resolveConnection() falls through to
    // the legacy OAuth path. The mocked resolveOAuthConnection throws, which
    // documents current behavior — user-token-only without an OAuth
    // connection is not a supported install configuration.
    getSecureKeyAsyncMock.mockImplementation(async (key: string) => {
      if (key === credentialKey("slack_channel", "user_token")) {
        return USER_TOKEN;
      }
      return null;
    });

    await expect(slackProvider.resolveConnection!()).rejects.toThrow(
      OAUTH_FALLBACK_SENTINEL,
    );
  });

  test("raw bot token helper resolves the requested OAuth account even when cache is warm", async () => {
    getSecureKeyAsyncMock.mockImplementation(async () => null);
    resolveOAuthConnectionMock.mockImplementation(
      async (_provider: string, opts?: { account?: string }) => {
        const account = opts?.account ?? "default";
        return makeTokenConnection(account, `token-${account}`);
      },
    );

    await slackProvider.resolveConnection!("workspace-a");

    const result = await withSlackBotToken("workspace-b", async (token) => {
      return token;
    });

    expect(result).toBe("token-workspace-b");
    expect(resolveOAuthConnectionMock).toHaveBeenCalledWith("slack", {
      account: "workspace-b",
    });
  });

  test("bot id resolver maps Slack bot ids through the bot token", async () => {
    const resolved = await slackProvider.resolveConnection!();
    expect(resolved).toBeUndefined();

    const userId = await resolveSlackBotUserId(undefined, "B_ASSISTANT");
    const repeatedUserId = await resolveSlackBotUserId(
      undefined,
      "B_ASSISTANT",
    );

    expect(userId).toBe("U_BOT");
    expect(repeatedUserId).toBe("U_BOT");
    const botsInfoCalls = captured.filter((c) => c.url.includes("/bots.info"));
    expect(botsInfoCalls).toHaveLength(2);
    for (const call of botsInfoCalls) {
      expect(call.authorization).toBe(`Bearer ${BOT_TOKEN}`);
    }
  });
});
