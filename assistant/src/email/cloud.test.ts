/**
 * Tests for getEmailStatus — the email status logic the route delegates to
 * and the `assistant email status` CLI command invokes directly.
 *
 * Pins the configured-service rule: a registered Cadet inbox wins (the
 * cloud path is the built-in "cadet" service), a credential-backed provider
 * (resend, mailgun) shows only when the Cadet path has nothing configured —
 * no platform credentials, or no registered inbox. Cloud transport failures
 * after identity are NOT fallback-worthy: a registered inbox may exist and
 * reporting a credential-backed provider would mask the blip.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

let credentialEmailService: string | undefined;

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

// ---------------------------------------------------------------------------
// Mocks — must be declared before importing the module under test
// ---------------------------------------------------------------------------

mock.module("../cloud/client.js", () => ({
  CadetCloudClient: {
    create: async () => cloudClient,
  },
}));

mock.module("./email-service.js", () => ({
  resolveConfiguredEmailService: async () => credentialEmailService,
}));

mock.module("./registered-inbox.js", () => ({
  listEmailAddresses: async () =>
    listAddressesOk
      ? { ok: true as const, addresses: emailAddresses }
      : { ok: false as const, detail: "cloud down", status: 503 },
  invalidateRegisteredInboxCache: () => {},
}));

let listAddressesOk = true;

import { NotFoundError, UnauthorizedError } from "../runtime/routes/errors.js";
import { getEmailStatus } from "./cloud.js";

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
  credentialEmailService = undefined;
  listAddressesOk = true;
  emailAddresses = [{ id: "ea_1", address: "bot@mycadet.bot" }];
  cloudClient = {
    cloudAssistantId: "asst_1",
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => cloudStatusBody,
    }),
  };
});

describe("getEmailStatus — the configured email service", () => {
  test("reports the registered inbox as the cadet service with its usage", async () => {
    const result = await getEmailStatus();

    expect(result.provider).toBe("cadet");
    expect(result.address).toBe("bot@mycadet.bot");
    expect(result.status).toBe("active");
    expect(result.usage).toEqual(cloudStatusBody.usage);
  });

  test("falls back to the credential-backed provider when platform credentials are missing", async () => {
    credentialEmailService = "resend";
    cloudClient = null;

    const result = await getEmailStatus();

    expect(result.provider).toBe("resend");
    expect(result.address).toBeUndefined();
    expect(result.status).toBe("configured");
  });

  test("falls back to the credential-backed provider when the assistant id is missing", async () => {
    credentialEmailService = "mailgun";
    cloudClient = { ...cloudClient!, cloudAssistantId: null };

    const result = await getEmailStatus();

    expect(result.provider).toBe("mailgun");
    expect(result.status).toBe("configured");
  });

  test("falls back to the credential-backed provider when no inbox is registered", async () => {
    credentialEmailService = "resend";
    emailAddresses = [];

    const result = await getEmailStatus();

    expect(result.provider).toBe("resend");
    expect(result.status).toBe("configured");
  });

  test("keeps the unauthorized error when no credential-backed provider is configured", async () => {
    cloudClient = null;

    await expect(getEmailStatus()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("keeps the not-found error when no credential-backed provider is configured", async () => {
    emailAddresses = [];

    await expect(getEmailStatus()).rejects.toBeInstanceOf(NotFoundError);
  });

  test("does not mask a cloud status fetch failure with a credential-backed answer", async () => {
    credentialEmailService = "resend";
    cloudClient = {
      ...cloudClient!,
      fetch: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ detail: "cloud unavailable" }),
      }),
    };

    await expect(getEmailStatus()).rejects.toMatchObject({
      code: "STATUS_FAILED",
    });
  });

  test("does not mask a cloud listing failure with a credential-backed answer", async () => {
    credentialEmailService = "resend";
    listAddressesOk = false;

    await expect(getEmailStatus()).rejects.toMatchObject({
      code: "LIST_FAILED",
    });
  });
});
