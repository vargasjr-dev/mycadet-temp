import { describe, expect, test } from "bun:test";

import { ProviderUnavailableError } from "../../messaging/providers/retry-policy.js";
import { SlackApiError } from "../../messaging/providers/slack/web-api-transport.js";
import { BackendUnavailableError } from "../../util/errors.js";
import { failedSend } from "./shared.js";

describe("failedSend", () => {
  test("marks a send the provider cannot have accepted", () => {
    for (const err of [
      new ProviderUnavailableError("down", true),
      new SlackApiError("rate_limited", { status: 429, refused: true }),
      new BackendUnavailableError("credential store unreachable"),
      Object.assign(new Error("Unable to connect"), {
        code: "ConnectionRefused",
      }),
    ]) {
      expect(failedSend(err, "hello")).toEqual({
        success: false,
        error: err.message,
        undelivered: true,
      });
    }
  });

  test("leaves unmarked anything that may have been posted or cannot work", () => {
    for (const err of [
      new ProviderUnavailableError("timed out", false),
      new SlackApiError("channel_not_found"),
      Object.assign(new Error("closed"), { code: "ECONNRESET" }),
      new DOMException("The operation timed out.", "TimeoutError"),
      "odd",
    ]) {
      expect(failedSend(err, "hello").undelivered).toBe(false);
    }
  });

  test("leaves unmarked a long text, whose first part may be out", () => {
    const err = new ProviderUnavailableError("down", true);
    expect(failedSend(err, "x".repeat(1_501)).undelivered).toBe(false);
  });
});
