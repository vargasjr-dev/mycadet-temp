import { z } from "zod";
import { fetchImpl } from "../fetch.js";
import { getLogger } from "../logger.js";
import { retryableFetch } from "../util/retryable-fetch.js";

const log = getLogger("intercept-reply");
const slackAck = z.object({ ok: z.literal(true) });

/** Plain-text replies to messages the Gateway consumed before a turn. */
export function sendSlackReply(
  botToken: string,
  channel: string,
  threadTs: string | undefined,
  text: string,
) {
  return postReply(
    "Slack",
    "https://slack.com/api/chat.postMessage",
    `Bearer ${botToken}`,
    {
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    },
  );
}

export function sendDiscordReply(
  botToken: string,
  channelId: string,
  text: string,
) {
  return postReply(
    "Discord",
    `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`,
    `Bot ${botToken}`,
    {
      content: text,
      allowed_mentions: { parse: [] },
    },
  );
}

async function postReply(
  provider: "Slack" | "Discord",
  url: string,
  authorization: string,
  body: Record<string, unknown>,
): Promise<void> {
  const failure = (response: Response) =>
    new Error(`${provider} reply failed (HTTP ${response.status})`);
  await retryableFetch(
    {
      provider,
      operation: "sendReply",
      log,
      configFile: undefined,
      configSection: provider.toLowerCase(),
      doFetch: () =>
        fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        }),
    },
    {
      throwTerminal: async (response) => {
        throw failure(response);
      },
      describeRetryable: async (response) => ({
        error: failure(response),
        retryAfter: response.headers.get("retry-after"),
      }),
      parseSuccess: async (response) => {
        // Slack can refuse a message with HTTP 200.
        if (
          provider === "Slack" &&
          !slackAck.safeParse(await response.json()).success
        ) {
          throw new Error("Slack refused reply");
        }
        if (provider === "Discord") await response.body?.cancel();
      },
    },
  );
}
