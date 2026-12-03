/**
 * Tests for the BYO-provider reporting in the email status route.
 *
 * Pins the incremental reshape of `assistant email status`: the route
 * detects BYO email providers (resend, mailgun) through the same
 * credential-presence detection the email channel's readiness check
 * applies, reports them alongside a registered Cadet inbox, and falls back
 * to a BYO-only status when the Cadet inbox path has nothing to show (no
 * platform credentials, or no registered inbox). Cloud transport failures
 * after identity are NOT fallback-worthy: a registered inbox may exist and
 * reporting BYO-only would mask the blip.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

let byoEmailService: string | undefined;

let cloudClient: null | {
  cloudAssistantId: string | null;
  fetch: (
    url: string,
    init?: unknown,
  ) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }>;
};

let emailAddresses: Array<{ id: string; address: string }>;
let listAddressesOk: boolean;

// ---------------------------------------------------------------------------
// Mocks — must be declared before importing the module under test
// ---------------------------------------------------------------------------

mock.module("../../../cloud/client.js", () => ({
  CadetCloudClient: {
    create: async () => cloudClient,
  },
}));

mock.module("../../../email/byo-email-credential.js", () => ({
  resolveConfiguredByoEmailService: async () => byoEmailService,
}));

mock.module("../../../email/registered-inbox.js", () => ({
  listEmailAddresses: async () =>
    listAddressesOk
      ? { ok: true as const, addresses: emailAddresses }
      : { ok: false as const, detail: "cloud down", status: 503 },
  invalidateRegisteredInboxCache: () => {},
}));

mock.module("../../../daemon/handlers/config-channels.js", () => ({
  getReadinessService: () => ({ invalidateChannel: () => {} }),
}));

import { handleEmailStatus } from "../email-routes.js";
import { NotFoundError, UnauthorizedError } from "../errors.js";

const cloudStatusBody = {
  address: "bot@mycadet.bot",
  status: "active",
  created_at: "2026-01-01T00:00:00Z",
  usage: {
    sent_today: 1,
    daily_limit: 100,
    received_today: 0,
    sent_this_month: 5,
    received_this_month: 2,
  },
};

beforeEach(() => {
  byoEmailService = undefined;
  emailAddresses = [{ id: "ea_1", address: "bot@mycadet.bot" }];
  listAddressesOk = true;
  cloudClient = {
    cloudAssistantId: "asst_1",
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => cloudStatusBody,
    }),
  };
});

describe("handleEmailStatus — BYO providers", () => {
  test("reports the registered inbox as the cadet provider, with a BYO provider alongside", async () => {
    byoEmailService = "resend";

    const result = await handleEmailStatus({
      queryParams: {},
      body: {},
    });

    expect(result.address).toBe("bot@mycadet.bot");
    expect(result.providers).toEqual([
      { id: "cadet", configured: true },
      { id: "resend", configured: true },
    ]);
  });

  test("lists only cadet when no BYO credential is stored", async () => {
    const result = await handleEmailStatus({
      queryParams: {},
      body: {},
    });

    expect(result.providers).toEqual([{ id: "cadet", configured: true }]);
  });

  test("falls back to the BYO provider when platform credentials are missing", async () => {
    byoEmailService = "resend";
    cloudClient = null;

    const result = await handleEmailStatus({
      queryParams: {},
      body: {},
    });

    expect(result.address).toBeUndefined();
    expect(result.status).toBe("configured");
    expect(result.providers).toEqual([{ id: "resend", configured: true }]);
  });

  test("falls back to the BYO provider when the assistant id is missing", async () => {
    byoEmailService = "mailgun";
    cloudClient = { ...cloudClient!, cloudAssistantId: null };

    const result = await handleEmailStatus({
      queryParams: {},
      body: {},
    });

    expect(result.providers).toEqual([{ id: "mailgun", configured: true }]);
  });

  test("falls back to the BYO provider when no inbox is registered", async () => {
    byoEmailService = "resend";
    emailAddresses = [];

    const result = await handleEmailStatus({
      queryParams: {},
      body: {},
    });

    expect(result.status).toBe("configured");
    expect(result.providers).toEqual([{ id: "resend", configured: true }]);
  });

  test("keeps the unauthorized error when no BYO provider is configured", async () => {
    cloudClient = null;

    await expect(
      handleEmailStatus({ queryParams: {}, body: {} }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("keeps the not-found error when no BYO provider is configured", async () => {
    emailAddresses = [];

    await expect(
      handleEmailStatus({ queryParams: {}, body: {} }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("does not mask a cloud status fetch failure with a BYO-only answer", async () => {
    byoEmailService = "resend";
    cloudClient = {
      ...cloudClient!,
      fetch: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ detail: "cloud unavailable" }),
      }),
    };

    await expect(
      handleEmailStatus({ queryParams: {}, body: {} }),
    ).rejects.toMatchObject({ code: "STATUS_FAILED" });
  });
});
