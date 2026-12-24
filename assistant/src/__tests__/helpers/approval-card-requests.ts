import { beforeEach } from "bun:test";

import { credentialKey } from "../../security/credential-key.js";
import { mockHttp } from "../requests-mock.js";
import { useMemorySecureKeys } from "./secure-keys.js";

export function useApprovalCardRequests() {
  beforeEach(() => {
    useMemorySecureKeys({
      [credentialKey("slack_channel", "bot_token")]: "xoxb-test",
      [credentialKey("telegram", "bot_token")]: "test-token",
      [credentialKey("discord_channel", "bot_token")]: "test-token",
    });
    const http = mockHttp();
    http.on("slack.com/api/conversations.history", () =>
      Response.json({ ok: true, messages: [] }),
    );
    http.on("slack.com/api/chat.update", () => Response.json({ ok: true }));
    http.on("api.telegram.org", () =>
      Response.json({ ok: true, result: true }),
    );
    http.on("discord.com/api/", () =>
      Response.json({ id: "123456789012345678" }),
    );
  });
  return (path: string) =>
    mockHttp()
      .calls()
      .filter((c) => new URL(c.url).pathname.endsWith(path));
}
