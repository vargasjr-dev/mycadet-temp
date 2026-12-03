/**
 * A stored or deleted credential-backed provider credential must drop the
 * readiness service's cached email snapshot: the provider check lives in the TTL-cached
 * remote bucket, so without the invalidation the channel badge serves the
 * pre-write verdict for the rest of the TTL.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

let invalidatedChannels: string[];

mock.module("../daemon/handlers/config-channels.js", () => ({
  getReadinessService: () => ({
    invalidateChannel: (channel: string) => {
      invalidatedChannels.push(channel);
    },
  }),
}));

import { invalidateEmailReadinessForCredentialChange } from "./email-service.js";

describe("invalidateEmailReadinessForCredentialChange", () => {
  beforeEach(() => {
    invalidatedChannels = [];
  });

  test("invalidates the email channel for each provider credential", async () => {
    await invalidateEmailReadinessForCredentialChange("resend");
    await invalidateEmailReadinessForCredentialChange("mailgun");

    expect(invalidatedChannels).toEqual(["email", "email"]);
  });

  test("leaves other services' credentials alone", async () => {
    await invalidateEmailReadinessForCredentialChange("telegram");
    await invalidateEmailReadinessForCredentialChange("slack_channel");

    expect(invalidatedChannels).toEqual([]);
  });
});
