import { beforeEach, describe, expect, test } from "bun:test";

import {
  type HttpRequestRecord,
  mockHttp,
  useCliRequests,
} from "../../../__tests__/requests-mock.js";

const ipc = useCliRequests();

import { useOAuthConnections } from "../../../__tests__/helpers/oauth-connections.js";
const { keys, seedProvider } = useOAuthConnections();
const requests: HttpRequestRecord[] = [];
function slackBot() {
  keys["credential/slack_channel/bot_token"] = "xoxb-test";
  keys["credential/slack_channel/app_token"] = "xapp-test";
}
import { botProviderForChannel } from "@mycadet/service-contracts/channels";
import type { Command } from "commander";

import { runCliCommand } from "../__tests__/cli-test-harness.js";
import { registerChannelsCommand } from "./index.js";
import { REQUESTABLE_CHANNELS } from "./request.js";

beforeEach(() => {
  requests.length = 0;
  seedProvider("slack_channel", "https://slack.com/api");
  seedProvider("discord_channel", "https://discord.com/api/v10");
  mockHttp().on(/slack.com|discord.com/, (req) => {
    requests.push(req);
    return { ok: true, user_id: "U0BOT" };
  });
});

/**
 * The shipped registration, plus the `--json` leaf option the program
 * normally attaches after every command is registered.
 */
function registerChannels(program: Command): void {
  registerChannelsCommand(program, (code) => {
    process.exitCode = code;
  });
  program.commands
    .find((c) => c.name() === "channels")
    ?.commands.find((c) => c.name() === "request")
    ?.option("--json");
}

function runChannelsRequest(args: string[]) {
  return runCliCommand(registerChannels, ["channels", "request", ...args]);
}

describe("channel to bot provider", () => {
  test("names the bot credential's provider for every built-in bot channel", () => {
    // The map is the contract's, not a copy: the command answers exactly what
    // CHANNEL_BOT_PROVIDER says, including telegram, whose bot key carries no
    // suffix because Telegram has no user-identity integration.
    expect(botProviderForChannel("slack")).toBe("slack_channel");
    expect(botProviderForChannel("discord")).toBe("discord_channel");
    expect(botProviderForChannel("telegram")).toBe("telegram");
    expect([...REQUESTABLE_CHANNELS].sort()).toEqual([
      "discord",
      "slack",
      "telegram",
    ]);
  });

  test("a channel without a bot credential resolves to nothing", () => {
    expect(botProviderForChannel("phone")).toBeUndefined();
    expect(botProviderForChannel("cadet")).toBeUndefined();
    expect(botProviderForChannel("not-a-channel")).toBeUndefined();
  });

  test("an inherited object property is not a channel", () => {
    expect(botProviderForChannel("constructor")).toBeUndefined();
    expect(botProviderForChannel("toString")).toBeUndefined();
    expect(botProviderForChannel("__proto__")).toBeUndefined();
  });
});

describe("assistant channels request", () => {
  test("requests as the channel's bot, in-process, never over IPC", async () => {
    slackBot();
    const { stdout, exitCode } = await runChannelsRequest([
      "slack",
      "-s",
      "/auth.test",
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.calls()).toEqual([]);
    expect(requests).toMatchObject([
      {
        url: "https://slack.com/api/auth.test",
        headers: { authorization: "Bearer xoxb-test" },
      },
    ]);
    expect(stdout).toContain("U0BOT");
  });

  test("forwards method and JSON body the way oauth request does", async () => {
    slackBot();
    await runChannelsRequest([
      "slack",
      "-s",
      "-X",
      "POST",
      "-d",
      '{"channel":"D0123456789","limit":20}',
      "/conversations.history",
    ]);

    expect(requests).toMatchObject([
      {
        url: "https://slack.com/api/conversations.history",
        method: "POST",
        body: { channel: "D0123456789", limit: 20 },
      },
    ]);
  });

  test("never offers the person's OAuth integration for a bot channel", async () => {
    keys["credential/discord_channel/bot_token"] = "discord_channel-token";
    await runChannelsRequest(["discord", "-s", "/users/@me"]);
    expect(requests).toMatchObject([
      { headers: { authorization: "Bot discord_channel-token" } },
    ]);
  });

  test("a channel with no bot credential is refused before any request", async () => {
    const { stderr, exitCode } = await runChannelsRequest([
      "phone",
      "/anything",
    ]);

    expect(exitCode).toBe(1);
    expect(requests).toEqual([]);
    expect(stderr).toContain('Channel "phone" has no bot credential');
    expect(stderr).toContain("plugins search");
  });

  test("names the channel command, not the OAuth one, in its diagnostics hint", async () => {
    const { stderr, exitCode } = await runChannelsRequest([
      "slack",
      "/auth.test",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("assistant channels get slack");
    expect(stderr).not.toContain("oauth providers get");
  });

  test("a disconnected bot keeps the JSON envelope and the hint", async () => {
    const { stdout, exitCode } = await runChannelsRequest([
      "slack",
      "--json",
      "/auth.test",
    ]);

    expect(exitCode).toBe(1);
    const envelope = JSON.parse(stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error).toContain("No active OAuth connection");
    expect(envelope.error).toContain("assistant channels get slack");
  });
});
