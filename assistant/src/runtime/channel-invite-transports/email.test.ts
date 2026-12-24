/**
 * Tests for the email invite adapter.
 *
 * Verifies that the email adapter resolves the assistant's address from the
 * shared registered-inbox reader (the cloud is the only writer of managed
 * inbox registrations) and falls back to `undefined` when no address is
 * registered or the cloud cannot be asked.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { useCloudIdentity } from "../../__tests__/helpers/cloud.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { invalidateRegisteredInboxCache } from "../../email/registered-inbox.js";
import { resolveAdapterHandle } from "../channel-invite-transport.js";
import { emailInviteAdapter } from "./email.js";

const connect = useCloudIdentity();

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("emailInviteAdapter", () => {
  beforeEach(() => {
    invalidateRegisteredInboxCache();
  });

  test("returns the registered address via resolveChannelHandleAsync", async () => {
    connect();
    mockHttp().on("/email-addresses/", () =>
      Response.json({
        count: 1,
        results: [{ id: "ea_1", address: "user@example.com" }],
      }),
    );

    const handle = await resolveAdapterHandle(emailInviteAdapter);
    expect(handle).toBe("user@example.com");
  });

  test("returns undefined when no inbox is registered", async () => {
    connect();
    mockHttp().on("/email-addresses/", () =>
      Response.json({ count: 0, results: [] }),
    );
    const handle = await resolveAdapterHandle(emailInviteAdapter);
    expect(handle).toBeUndefined();
  });

  test("returns undefined when the cloud is not connected", async () => {
    const handle = await resolveAdapterHandle(emailInviteAdapter);
    expect(handle).toBeUndefined();
  });

  test("returns undefined when the cloud cannot be asked", async () => {
    connect();
    mockHttp().on("/email-addresses/", () => new Response("", { status: 503 }));

    const handle = await resolveAdapterHandle(emailInviteAdapter);
    expect(handle).toBeUndefined();
  });

  test("returns undefined on a network failure", async () => {
    connect();
    mockHttp().on("/email-addresses/", () => {
      throw new Error("offline");
    });

    const handle = await resolveAdapterHandle(emailInviteAdapter);
    expect(handle).toBeUndefined();
  });

  test("a local email.address config value cannot supply the handle", async () => {
    // Registration lives on the cloud; a stray config value (a key
    // nothing writes) must not surface as the assistant's address.
    setConfig("email", { address: "stale@example.com" });
    connect();
    mockHttp().on("/email-addresses/", () =>
      Response.json({ count: 0, results: [] }),
    );

    const handle = await resolveAdapterHandle(emailInviteAdapter);
    expect(handle).toBeUndefined();

    setConfig("email", {});
  });

  test("adapter channel is email", () => {
    expect(emailInviteAdapter.channel).toBe("email");
  });

  test("does not define sync resolveChannelHandle", () => {
    expect(emailInviteAdapter.resolveChannelHandle).toBeUndefined();
  });

  test("does not define buildShareLink or extractInboundToken", () => {
    expect(emailInviteAdapter.buildShareLink).toBeUndefined();
    expect(emailInviteAdapter.extractInboundToken).toBeUndefined();
  });
});
