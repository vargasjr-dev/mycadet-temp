import { beforeEach, describe, expect, mock, test } from "bun:test";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { seedApp } from "../../__tests__/helpers/seed-app.js";
import { ServiceUnavailableError } from "./errors.js";
import { BadRequestError, NotFoundError } from "./errors.js";

// ---------------------------------------------------------------------------
// Mocks — must be declared before any imports that pull in mocked modules
// ---------------------------------------------------------------------------

const secureKeyValues = useMemorySecureKeyMap();
let connectionByProvider: Record<string, unknown> = {};
mock.module("../../oauth/oauth-store.js", () => ({
  getConnectionByProvider: (key: string) =>
    connectionByProvider[key] ?? undefined,
}));

// The route handler resolves auth via messaging/providers/slack/auth.ts, which
// imports the OAuth connection resolver. Socket Mode (bot token) never reaches
// it, but the module must be stubbed so the import graph loads under the
// partial secure-keys mock.
mock.module("../../oauth/connection-resolver.js", () => ({
  resolveOAuthConnection: async () => {
    throw new Error("No OAuth connection (Socket Mode test)");
  },
}));

let listConversationsResult: unknown = { ok: true, channels: [] };
let userInfoResults: Map<string, unknown> = new Map();

let postMessageResult: unknown = {
  ok: true,
  ts: "1234567890.123456",
  channel: "C123",
  message: { ts: "1234567890.123456", text: "", type: "message" },
};

let listUsersPages: unknown[] = [{ ok: true, members: [] }];
let listUsersCalls: Array<{ cursor: string | undefined }> = [];
mock.module("../../messaging/providers/slack/client.js", () => ({
  listConversations: async () => listConversationsResult,
  userInfo: async (_token: string, userId: string) => {
    const result = userInfoResults.get(userId);
    if (result) {
      return result;
    }
    throw new Error(`User not found: ${userId}`);
  },
  postMessage: async (
    _token: unknown,
    _channel: string,
    _text: string,
    _opts?: unknown,
  ) => postMessageResult,
  listUsers: async (_token: string, _limit: number, cursor?: string) => {
    listUsersCalls.push({ cursor });
    return listUsersPages[listUsersCalls.length - 1];
  },
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

const { handleListSlackChannels } =
  await import("./integrations/slack/channels.js");

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function configureToken() {
  // Socket Mode bot token — the connected Channels-page install. resolveSlackAuth
  // returns it directly for both the presence ("bot") and share-picker ("user")
  // paths, so no OAuth connection resolution is involved.
  secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
}

beforeEach(() => {
  secureKeyValues.clear();
  connectionByProvider = {};
  listConversationsResult = { ok: true, channels: [] };
  userInfoResults = new Map();
});

describe("handleListSlackChannels", () => {
  test("throws ServiceUnavailableError when no token is configured", async () => {
    expect(handleListSlackChannels()).rejects.toThrow(ServiceUnavailableError);
  });

  test("returns channels sorted by type then name", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        {
          id: "D1",
          name: undefined,
          is_im: true,
          user: "U1",
          is_private: true,
        },
        { id: "C2", name: "beta-channel", is_channel: true },
        { id: "C1", name: "alpha-channel", is_channel: true },
        { id: "G1", name: "group-chat", is_mpim: true, is_private: true },
      ],
    };

    userInfoResults.set("U1", {
      ok: true,
      user: {
        id: "U1",
        name: "alice",
        profile: { display_name: "Alice Smith" },
      },
    });

    const result: {
      channels: Array<Record<string, unknown>>;
    } = await handleListSlackChannels();

    expect(result.channels).toHaveLength(4);
    expect(result.channels[0]).toEqual({
      id: "C1",
      name: "alpha-channel",
      type: "channel",
      isPrivate: false,
      isMember: false,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
    expect(result.channels[1]).toEqual({
      id: "C2",
      name: "beta-channel",
      type: "channel",
      isPrivate: false,
      isMember: false,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
    expect(result.channels[2]).toEqual({
      id: "G1",
      name: "group-chat",
      type: "group",
      isPrivate: true,
      isMember: true,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
    expect(result.channels[3]).toEqual({
      id: "D1",
      name: "Alice Smith",
      type: "dm",
      isPrivate: true,
      isMember: true,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
  });

  test("maps isMember, memberCount, topic, and purpose fallback from the raw payload", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        {
          id: "C1",
          name: "with-topic",
          is_channel: true,
          is_member: true,
          num_members: 42,
          topic: { value: "P2 incident triage" },
          purpose: { value: "unused purpose" },
        },
        {
          id: "C2",
          name: "purpose-fallback",
          is_channel: true,
          num_members: 7,
          topic: { value: "" },
          purpose: { value: "Escalation hand-offs" },
        },
        {
          id: "C3",
          name: "bare-channel",
          is_channel: true,
        },
      ],
    };

    const result: {
      channels: Array<Record<string, unknown>>;
    } = await handleListSlackChannels();

    expect(result.channels[0]).toEqual({
      id: "C3",
      name: "bare-channel",
      type: "channel",
      isPrivate: false,
      isMember: false,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
    expect(result.channels[1]).toEqual({
      id: "C2",
      name: "purpose-fallback",
      type: "channel",
      isPrivate: false,
      isMember: false,
      memberCount: 7,
      topic: "Escalation hand-offs",
      imageUrl: null,
    });
    expect(result.channels[2]).toEqual({
      id: "C1",
      name: "with-topic",
      type: "channel",
      isPrivate: false,
      isMember: true,
      memberCount: 42,
      topic: "P2 incident triage",
      imageUrl: null,
    });
  });

  test("populates imageUrl on DM rows from the userInfo profile", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        { id: "D1", is_im: true, user: "U1", is_private: true },
        { id: "D2", is_im: true, user: "U2", is_private: true },
      ],
    };

    userInfoResults.set("U1", {
      ok: true,
      user: {
        id: "U1",
        name: "alice",
        profile: {
          display_name: "Alice Smith",
          image_48: "https://avatars.example.com/u1_48.png",
        },
      },
    });
    userInfoResults.set("U2", {
      ok: true,
      user: {
        id: "U2",
        name: "bob",
        profile: { display_name: "Bob Jones" },
      },
    });

    const result: {
      channels: Array<Record<string, unknown>>;
    } = await handleListSlackChannels();

    expect(result.channels[0]).toEqual({
      id: "D1",
      name: "Alice Smith",
      type: "dm",
      isPrivate: true,
      isMember: true,
      memberCount: null,
      topic: null,
      imageUrl: "https://avatars.example.com/u1_48.png",
    });
    expect(result.channels[1]).toEqual({
      id: "D2",
      name: "Bob Jones",
      type: "dm",
      isPrivate: true,
      isMember: true,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
  });

  test("memberOnly=true filters out non-member channels before normalizing", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        { id: "C1", name: "member-channel", is_channel: true, is_member: true },
        { id: "C2", name: "other-channel", is_channel: true, is_member: false },
        { id: "C3", name: "bare-channel", is_channel: true },
      ],
    };

    const result: { channels: Array<Record<string, unknown>> } =
      await handleListSlackChannels({
        queryParams: { memberOnly: "true" },
      });

    expect(result.channels).toHaveLength(1);
    expect(result.channels[0]).toEqual({
      id: "C1",
      name: "member-channel",
      type: "channel",
      isPrivate: false,
      isMember: true,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
  });

  test("memberOnly=true keeps group DMs but excludes 1:1 DMs (person-scoped)", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        { id: "C2", name: "other-channel", is_channel: true, is_member: false },
        { id: "D1", is_im: true, user: "U1", is_private: true },
        { id: "G1", name: "group-chat", is_mpim: true, is_private: true },
      ],
    };

    const result: { channels: Array<Record<string, unknown>> } =
      await handleListSlackChannels({
        queryParams: { memberOnly: "true" },
      });

    expect(result.channels.map((c) => c.id)).toEqual(["G1"]);
    expect(result.channels[0]).toEqual({
      id: "G1",
      name: "group-chat",
      type: "group",
      isPrivate: true,
      isMember: true,
      memberCount: null,
      topic: null,
      imageUrl: null,
    });
  });

  test("drops Slackbot and deleted-user IMs from the share picker path", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        { id: "D1", is_im: true, user: "USLACKBOT", is_private: true },
        {
          id: "D2",
          is_im: true,
          user: "U2",
          is_private: true,
          is_user_deleted: true,
        },
        { id: "D3", is_im: true, user: "U3", is_private: true },
      ],
    };
    userInfoResults.set("U3", {
      ok: true,
      user: { id: "U3", name: "carol", profile: { display_name: "Carol" } },
    });

    const all: {
      channels: Array<Record<string, unknown>>;
    } = await handleListSlackChannels({});
    expect(all.channels.map((c) => c.id)).toEqual(["D3"]);
  });

  test("omitting memberOnly returns all conversations", async () => {
    configureToken();

    listConversationsResult = {
      ok: true,
      channels: [
        { id: "C1", name: "member-channel", is_channel: true, is_member: true },
        { id: "C2", name: "other-channel", is_channel: true, is_member: false },
      ],
    };

    const result: {
      channels: Array<Record<string, unknown>>;
    } = await handleListSlackChannels({});

    expect(result.channels).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Mocks — must be declared before any imports that pull in mocked modules
// ---------------------------------------------------------------------------
//
// This file covers the share HANDLER's contract: token-not-configured, input
// validation, app lookup, and the success response shape. Which Slack identity
// the post authenticates as (always the bot) is proven end-to-end at the wire
// level in the routes' token-routing.test.ts, so it is deliberately not
// re-asserted here.

// The route resolves auth via messaging/providers/slack/auth.ts, which imports
// the OAuth connection resolver; stub it so the import graph loads (Socket Mode
// never reaches it).

mock.module("../../oauth/oauth-store.js", () => ({
  getConnectionByProvider: (key: string) =>
    connectionByProvider[key] ?? undefined,
}));
mock.module("../../oauth/connection-resolver.js", () => ({
  resolveOAuthConnection: async () => {
    throw new Error("No OAuth connection (Socket Mode test)");
  },
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

const { handleShareToSlackChannel } =
  await import("./integrations/slack/share.js");

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  secureKeyValues.clear();
  connectionByProvider = {};
  postMessageResult = {
    ok: true,
    ts: "1234567890.123456",
    channel: "C123",
    message: { ts: "1234567890.123456", text: "", type: "message" },
  };
});

describe("handleShareToSlackChannel", () => {
  test("throws ServiceUnavailableError when no token is configured", async () => {
    expect(
      handleShareToSlackChannel({
        body: { appId: "app1", channelId: "C1" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
  });

  test("throws BadRequestError when missing required fields", async () => {
    secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
    expect(
      handleShareToSlackChannel({ body: { appId: "app1" } }),
    ).rejects.toThrow(BadRequestError);
  });

  test("throws NotFoundError when app not found", async () => {
    secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
    expect(
      handleShareToSlackChannel({
        body: { appId: "missing-app", channelId: "C1" },
      }),
    ).rejects.toThrow(NotFoundError);
  });

  test("posts message and returns success", async () => {
    secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
    seedApp({ id: "app1", name: "My App", description: "A great app" });

    const result: { ok: boolean; ts: string; channel: string } =
      await handleShareToSlackChannel({
        body: { appId: "app1", channelId: "C123", message: "Check this out!" },
      });

    expect(result.ok).toBe(true);
    expect(result.ts).toBe("1234567890.123456");
    expect(result.channel).toBe("C123");
  });
});

// ---------------------------------------------------------------------------
// Mocks — must be declared before any imports that pull in mocked modules
// ---------------------------------------------------------------------------

// The route resolves auth via messaging/providers/slack/auth.ts, which imports
// the OAuth connection resolver; stub it so the import graph loads (Socket Mode
// never reaches it).

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

const { handleListSlackUsers } = await import("./integrations/slack/users.js");

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function configureTokenSlackUsersRoutes() {
  secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
}

beforeEach(() => {
  secureKeyValues.clear();
  connectionByProvider = {};
  listUsersPages = [{ ok: true, members: [] }];
  listUsersCalls = [];
});

describe("handleListSlackUsers", () => {
  test("throws ServiceUnavailableError when no token is configured", async () => {
    expect(handleListSlackUsers()).rejects.toThrow(ServiceUnavailableError);
  });

  test("returns normalized users sorted by display name", async () => {
    configureTokenSlackUsersRoutes();

    listUsersPages = [
      {
        ok: true,
        members: [
          {
            id: "U2",
            name: "bob",
            real_name: "Bob Jones",
          },
          {
            id: "U1",
            name: "alice",
            profile: {
              display_name: "Alice Smith",
              image_48: "https://avatars.example.com/u1_48.png",
            },
          },
        ],
      },
    ];

    const result = await handleListSlackUsers();

    expect(result.users).toEqual([
      {
        id: "U1",
        username: "alice",
        displayName: "Alice Smith",
        imageUrl: "https://avatars.example.com/u1_48.png",
      },
      {
        id: "U2",
        username: "bob",
        displayName: "Bob Jones",
        imageUrl: null,
      },
    ]);
  });

  test("excludes deleted users, bots, and slackbot", async () => {
    configureTokenSlackUsersRoutes();

    listUsersPages = [
      {
        ok: true,
        members: [
          { id: "U1", name: "alice", real_name: "Alice Smith" },
          { id: "U2", name: "ghost", real_name: "Gone User", deleted: true },
          { id: "U3", name: "botuser", real_name: "Bot User", is_bot: true },
          { id: "USLACKBOT", name: "slackbot", real_name: "Slackbot" },
        ],
      },
    ];

    const result = await handleListSlackUsers();

    expect(result.users.map((u) => u.id)).toEqual(["U1"]);
  });

  test("paginates through response_metadata.next_cursor", async () => {
    configureTokenSlackUsersRoutes();

    listUsersPages = [
      {
        ok: true,
        members: [{ id: "U1", name: "alice", real_name: "Alice Smith" }],
        response_metadata: { next_cursor: "cursor-2" },
      },
      {
        ok: true,
        members: [{ id: "U2", name: "bob", real_name: "Bob Jones" }],
        response_metadata: { next_cursor: "" },
      },
    ];

    const result = await handleListSlackUsers();

    expect(listUsersCalls).toEqual([
      { cursor: undefined },
      { cursor: "cursor-2" },
    ]);
    expect(result.users.map((u) => u.id)).toEqual(["U1", "U2"]);
  });
});

mock.module("../../oauth/oauth-store.js", () => ({
  getConnectionByProvider: (key: string) =>
    connectionByProvider[key] ?? undefined,
}));
mock.module("../../oauth/connection-resolver.js", () => ({
  resolveOAuthConnection: async () => {
    throw new Error("No OAuth connection (Socket Mode test)");
  },
}));
