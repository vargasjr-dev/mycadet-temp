/**
 * Tests for `assistant/src/runtime/routes/channel-availability-routes.ts`.
 *
 * The handler returns a fixed base list (`slack`, `telegram`, `discord`,
 * `phone`) and
 * appends `email` when the cloud reports at least one registered email
 * address for this assistant. Platform failures fall back to base-only.
 *
 * Each entry is hydrated with display metadata from `CHANNEL_METADATA`
 * (label, subtitle, icon, supportsVerification, setupMessages) so clients
 * never need to carry per-channel switches.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  reseedMemorySecureKeys,
  useMemorySecureKeys,
} from "../../__tests__/helpers/secure-keys.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { CHANNEL_METADATA } from "../../channels/types.js";
import { setCloudAssistantId } from "../../config/env.js";
import { invalidateRegisteredInboxCache } from "../../email/registered-inbox.js";
import { credentialKey } from "../../security/credential-key.js";
afterEach(() => {
  invalidateRegisteredInboxCache();
  setCloudAssistantId(undefined);
});
let mockEmailAddressesResponse: {
  status: number;
  body: unknown;
} = {
  status: 200,
  body: { count: 0, results: [] },
};
let mockFetchThrows = false;
const mockSecureKeys = useMemorySecureKeys();

import {
  channelAvailabilityResponseSchema,
  ROUTES,
} from "./channel-availability-routes.js";

const handler = ROUTES[0]!.handler;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("channels/available", () => {
  beforeEach(() => {
    setCloudAssistantId("assistant-test-id");
    mockHttp().on(
      "GET",
      "/v1/assistants/assistant-test-id/email-addresses/",
      () => {
        if (mockFetchThrows) {
          throw new Error("platform unreachable");
        }
        return mockEmailAddressesResponse;
      },
    );
    mockEmailAddressesResponse = {
      status: 200,
      body: { count: 0, results: [] },
    };
    mockFetchThrows = false;
    reseedMemorySecureKeys(mockSecureKeys, {
      [credentialKey("cadet", "assistant_api_key")]: "key",
    });
  });

  test("base list only when no email address registered", async () => {
    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toEqual([
      "slack",
      "telegram",
      "discord",
      "phone",
    ]);
  });

  test("appends email when at least one address registered (count field)", async () => {
    mockEmailAddressesResponse = {
      status: 200,
      body: { count: 1, results: [{ id: "addr-1", address: "hi@bot" }] },
    };

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toEqual([
      "slack",
      "telegram",
      "discord",
      "phone",
      "email",
    ]);
  });

  test("appends email when results non-empty even without count field", async () => {
    mockEmailAddressesResponse = {
      status: 200,
      body: { results: [{ id: "addr-1", address: "hi@bot" }] },
    };

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toContain("email");
  });

  test("appends email when a your-own provider credential is stored", async () => {
    mockSecureKeys[credentialKey("resend", "api_key")] = "stored";

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toContain("email");
  });

  test("base list only when platform returns non-ok", async () => {
    mockEmailAddressesResponse = {
      status: 500,
      body: { detail: "boom" },
    };

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toEqual([
      "slack",
      "telegram",
      "discord",
      "phone",
    ]);
  });

  test("base list only when platform fetch throws (best-effort)", async () => {
    mockFetchThrows = true;

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toEqual([
      "slack",
      "telegram",
      "discord",
      "phone",
    ]);
  });

  test("base list only when no cloudAssistantId on client", async () => {
    setCloudAssistantId(undefined);
    mockHttp().on("POST", "/v1/internal/assistants/validate/", { status: 401 });

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.map((c) => c.id)).toEqual([
      "slack",
      "telegram",
      "discord",
      "phone",
    ]);
  });

  test("each channel entry carries display metadata from CHANNEL_METADATA", async () => {
    mockEmailAddressesResponse = {
      status: 200,
      body: { count: 1, results: [{ id: "addr-1", address: "hi@bot" }] },
    };

    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    for (const channel of result.channels) {
      const expected = Object.entries(CHANNEL_METADATA).find(
        ([id]) => id === channel.id,
      )?.[1];
      if (!expected) {
        throw new Error(`Missing metadata for channel ${channel.id}`);
      }
      // Plus `source`, which the metadata does not carry: it says who
      // contributes the row, and every row here comes from the assistant.
      expect(channel).toEqual({ ...expected, source: "default" });
    }
  });

  test("marks every channel the assistant ships as its own", async () => {
    // The base list is what a client compares a plugin-contributed row
    // against, so the marker has to be present rather than implied by an
    // absent field.
    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    expect(result.channels.every((c) => c.source === "default")).toBe(true);
  });

  test("email metadata: not verification-capable, mail icon", async () => {
    mockEmailAddressesResponse = {
      status: 200,
      body: { count: 1, results: [{ id: "addr-1", address: "hi@bot" }] },
    };

    const result = channelAvailabilityResponseSchema.parse(await handler({}));
    const email = result.channels.find((c) => c.id === "email");

    expect(email).toBeDefined();
    expect(email!.icon).toBe("mail");
    expect(email!.label).toBe("Email");
    expect(email!.supportsVerification).toBe(false);
  });

  test("slack/telegram/phone are all verification-capable", async () => {
    const result = channelAvailabilityResponseSchema.parse(await handler({}));
    for (const id of ["slack", "telegram", "phone"]) {
      const ch = result.channels.find((c) => c.id === id);
      expect(ch).toBeDefined();
      expect(ch!.supportsVerification).toBe(true);
      expect(ch!.setupMessages.guardian.length).toBeGreaterThan(0);
      expect(ch!.setupMessages.contact.length).toBeGreaterThan(0);
    }
  });

  test("offers Discord for verification, like the other text channels", async () => {
    const result = channelAvailabilityResponseSchema.parse(await handler({}));

    const discord = result.channels.find((c) => c.id === "discord");
    // Availability is what a client reads to decide whether to offer setup at
    // all, so a channel absent here can never be verified however complete its
    // transport is.
    expect(discord).toBeDefined();
    expect(discord!.supportsVerification).toBe(true);
    expect(discord!.source).toBe("default");
    expect(discord!.setupMessages.guardian).toContain("Discord");
    // This field carries a Lucide name, which a brand mark is not. A client
    // with room for one picks it by channel; every client can draw this.
    expect(discord!.icon).toBe("hash");
  });
});
