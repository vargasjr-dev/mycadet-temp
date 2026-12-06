import { describe, expect, test } from "bun:test";

import {
  COMPUTER_USE_SCREENSHOT_ATTACHMENT_IDS_KEY,
  computerUseScreenshotAttachmentIdsFromMetadata,
} from "./conversation-types.js";
import { isBackgroundConversationType } from "./conversation-types.js";

describe("computerUseScreenshotAttachmentIdsFromMetadata", () => {
  test("returns valid nonempty attachment ids", () => {
    expect(
      computerUseScreenshotAttachmentIdsFromMetadata({
        [COMPUTER_USE_SCREENSHOT_ATTACHMENT_IDS_KEY]: [
          "attachment-1",
          "",
          42,
          "attachment-2",
        ],
      }),
    ).toEqual(["attachment-1", "attachment-2"]);
  });

  test("treats absent and malformed metadata as legacy", () => {
    expect(computerUseScreenshotAttachmentIdsFromMetadata(undefined)).toEqual(
      [],
    );
    expect(
      computerUseScreenshotAttachmentIdsFromMetadata({
        [COMPUTER_USE_SCREENSHOT_ATTACHMENT_IDS_KEY]: "attachment-1",
      }),
    ).toEqual([]);
  });
});

describe("isBackgroundConversationType", () => {
  test("returns true for background", () => {
    expect(isBackgroundConversationType("background")).toBe(true);
  });

  test("returns true for scheduled", () => {
    expect(isBackgroundConversationType("scheduled")).toBe(true);
  });

  test("returns false for standard", () => {
    expect(isBackgroundConversationType("standard")).toBe(false);
  });

  test("returns false for null", () => {
    expect(isBackgroundConversationType(null)).toBe(false);
  });

  test("returns false for undefined", () => {
    expect(isBackgroundConversationType(undefined)).toBe(false);
  });

  test("returns false for empty string", () => {
    expect(isBackgroundConversationType("")).toBe(false);
  });

  test.each(["chat", "foo", "BACKGROUND", "Scheduled", " background "])(
    "returns false for unknown string %p",
    (value) => {
      expect(isBackgroundConversationType(value)).toBe(false);
    },
  );
});
