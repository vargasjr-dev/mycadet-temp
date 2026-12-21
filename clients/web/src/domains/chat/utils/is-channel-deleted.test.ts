import { describe, expect, test } from "bun:test";

import { isChannelDeleted } from "@/domains/chat/utils/is-channel-deleted";

describe("isChannelDeleted", () => {
  test("true only when the row carries a deletion stamp", () => {
    expect(
      isChannelDeleted({
        id: "m",
        role: "user",
        contentBlocks: [
          {
            type: "deleted",
            messageId: "source",
            timestamp: "2026-01-01T00:00:00Z",
            deletedAt: 1725100001000,
            text: "gone",
          },
        ],
      }),
    ).toBe(true);
    expect(
      isChannelDeleted({
        id: "m",
        role: "user",
        contentBlocks: [{ type: "text", text: "ok" }],
      }),
    ).toBe(false);
    expect(isChannelDeleted({ id: "m", role: "user" })).toBe(false);
  });
});
