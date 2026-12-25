import { beforeEach, describe, expect, test } from "bun:test";

import { useOAuthConnections } from "../../__tests__/helpers/oauth-connections.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import type { OutlookMessage } from "../../messaging/providers/outlook/types.js";
import { DeltaSyncExpiredError, outlookProvider } from "./outlook.js";
const { app, connect } = useOAuthConnections();
const replies: unknown[] = [];
function graphUrls() {
  return mockHttp()
    .calls()
    .filter((c) => c.url.startsWith("https://graph.microsoft.com/"))
    .map((c) => c.url);
}
const DELTA_LINK_1 =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc123";
const DELTA_LINK_2 =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=def456";
const NEXT_LINK =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=page2";

function makeMessage(overrides: Partial<OutlookMessage> = {}): OutlookMessage {
  return {
    id: overrides.id ?? "msg-1",
    conversationId: overrides.conversationId ?? "conv-1",
    subject: overrides.subject ?? "Test Subject",
    bodyPreview: overrides.bodyPreview ?? "Preview text",
    body: overrides.body ?? { contentType: "text", content: "Body text" },
    from: overrides.from ?? {
      emailAddress: { name: "Alice", address: "alice@example.com" },
    },
    toRecipients: overrides.toRecipients ?? [],
    ccRecipients: overrides.ccRecipients ?? [],
    receivedDateTime: overrides.receivedDateTime ?? "2025-06-15T10:00:00.000Z",
    isRead: overrides.isRead ?? false,
    hasAttachments: overrides.hasAttachments ?? false,
    parentFolderId: overrides.parentFolderId ?? "inbox-folder-id",
    categories: overrides.categories ?? [],
    flag: overrides.flag ?? { flagStatus: "notFlagged" },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  app("outlook", "app", "client");
  connect({
    id: "test-conn",
    provider: "outlook",
    oauthAppId: "app",
    createdAt: 1,
    updatedAt: 1,
  });
  replies.length = 0;
  mockHttp().on("graph.microsoft.com", () => replies.shift());
});

describe("Outlook email watcher — getInitialWatermark", () => {
  test("captures the deltaLink from the initial delta query", async () => {
    replies.push({
      value: [],
      "@odata.deltaLink": DELTA_LINK_1,
    });

    const watermark = await outlookProvider.getInitialWatermark("outlook");

    expect(watermark).toBe(DELTA_LINK_1);
    expect(graphUrls()[0]).toContain("/mailFolders/inbox/messages/delta");
  });

  test("throws when no deltaLink is returned", async () => {
    replies.push({
      value: [],
    });

    await expect(
      outlookProvider.getInitialWatermark("outlook"),
    ).rejects.toThrow("without returning a deltaLink");
  });
});

describe("Outlook email watcher — fetchNew", () => {
  test("returns empty items and initial watermark when no watermark provided", async () => {
    replies.push({
      value: [],
      "@odata.deltaLink": DELTA_LINK_1,
    });

    const result = await outlookProvider.fetchNew(
      "outlook",
      null,
      {},
      "watcher-1",
    );

    expect(result.items).toEqual([]);
    expect(result.watermark).toBe(DELTA_LINK_1);
  });

  test("returns new messages from delta query", async () => {
    const msg1 = makeMessage({ id: "msg-1", subject: "Hello" });
    const msg2 = makeMessage({
      id: "msg-2",
      subject: "World",
      from: {
        emailAddress: { name: "Bob", address: "bob@example.com" },
      },
    });

    replies.push({
      value: [msg1, msg2],
      "@odata.deltaLink": DELTA_LINK_2,
    });

    const result = await outlookProvider.fetchNew(
      "outlook",
      DELTA_LINK_1,
      {},
      "watcher-1",
    );

    expect(result.items).toHaveLength(2);
    expect(result.watermark).toBe(DELTA_LINK_2);

    expect(result.items[0].externalId).toBe("msg-1");
    expect(result.items[0].eventType).toBe("new_email");
    expect(result.items[0].summary).toBe("Email from Alice: Hello");

    expect(result.items[1].externalId).toBe("msg-2");
    expect(result.items[1].summary).toBe("Email from Bob: World");
  });

  test("returns empty items when delta has no new messages", async () => {
    replies.push({
      value: [],
      "@odata.deltaLink": DELTA_LINK_2,
    });

    const result = await outlookProvider.fetchNew(
      "outlook",
      DELTA_LINK_1,
      {},
      "watcher-1",
    );

    expect(result.items).toEqual([]);
    expect(result.watermark).toBe(DELTA_LINK_2);
  });

  test("handles pagination across multiple delta pages", async () => {
    const msg1 = makeMessage({ id: "msg-1", subject: "Page 1" });
    const msg2 = makeMessage({ id: "msg-2", subject: "Page 2" });

    // First call returns page 1 with nextLink
    replies.push({
      value: [msg1],
      "@odata.nextLink": NEXT_LINK,
    });

    // Second call returns page 2 with deltaLink (end of pagination)
    replies.push({
      value: [msg2],
      "@odata.deltaLink": DELTA_LINK_2,
    });

    const result = await outlookProvider.fetchNew(
      "outlook",
      DELTA_LINK_1,
      {},
      "watcher-1",
    );

    expect(result.items).toHaveLength(2);
    expect(result.items[0].externalId).toBe("msg-1");
    expect(result.items[1].externalId).toBe("msg-2");
    expect(result.watermark).toBe(DELTA_LINK_2);

    // First call uses the stored watermark (deltaLink)
    expect(graphUrls().map(decodeURIComponent)).toEqual([
      DELTA_LINK_1,
      NEXT_LINK,
    ]);
  });

  test("handles 410 expired sync state with fallback", async () => {
    replies.push({
      status: 410,
      body: { error: { message: "Sync state expired" } },
    });

    // Fallback: listMessages returns recent messages
    const recentMsg = makeMessage({ id: "recent-1", subject: "Recent Email" });
    replies.push({
      value: [recentMsg],
    });

    // After fallback, get fresh deltaLink
    replies.push({
      value: [],
      "@odata.deltaLink": DELTA_LINK_2,
    });

    const result = await outlookProvider.fetchNew(
      "outlook",
      DELTA_LINK_1,
      {},
      "watcher-1",
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0].externalId).toBe("recent-1");
    expect(result.items[0].summary).toBe("Email from Alice: Recent Email");
    expect(result.watermark).toBe(DELTA_LINK_2);

    // Verify fallback called listMessages with appropriate filter
    const listUrl = new URL(graphUrls()[1]);
    expect(listUrl.pathname).toContain("/mailFolders/inbox/messages");
    expect(listUrl.searchParams.get("$top")).toBe("20");
    expect(listUrl.searchParams.get("$filter")).toMatch(/receivedDateTime ge /);
  });

  test("empty delta response returns no items with updated watermark", async () => {
    replies.push({
      "@odata.deltaLink": DELTA_LINK_2,
    });

    const result = await outlookProvider.fetchNew(
      "outlook",
      DELTA_LINK_1,
      {},
      "watcher-1",
    );

    expect(result.items).toEqual([]);
    expect(result.watermark).toBe(DELTA_LINK_2);
  });
});

describe("DeltaSyncExpiredError", () => {
  test("has correct name and message", () => {
    const err = new DeltaSyncExpiredError("sync state lost");
    expect(err.name).toBe("DeltaSyncExpiredError");
    expect(err.message).toBe("sync state lost");
    expect(err).toBeInstanceOf(Error);
  });
});

describe("Outlook email watcher — provider metadata", () => {
  test("has correct id, displayName, and requiredCredentialService", () => {
    expect(outlookProvider.id).toBe("outlook");
    expect(outlookProvider.displayName).toBe("Outlook");
    expect(outlookProvider.requiredCredentialService).toBe("outlook");
  });
});
