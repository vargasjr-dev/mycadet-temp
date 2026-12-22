/**
 * Tests for the email service catalog module and the email status logic.
 *
 * resolveConfiguredEmailService: the currently configured email service —
 * a registered Cadet inbox is "cadet" (the cloud path is the built-in and
 * wins), a credential-backed provider (resend, mailgun) shows only when the
 * Cadet path has nothing, and nothing configured is `undefined`.
 *
 * getEmailStatus: the cloud client is only queried when the configured
 * service is "cadet"; a credential-backed provider returns the same shape
 * with its status, and nothing configured raises.
 *
 * invalidateEmailReadinessForCredentialChange: a stored or deleted
 * credential-backed provider credential must drop the readiness service's
 * cached email snapshot: the provider check lives in the TTL-cached remote
 * bucket, so without the invalidation the channel badge serves the
 * pre-write verdict for the rest of the TTL.
 *
 * One file, one set of module mocks: mock.module is process-wide across
 * co-run test files, so the registered-inbox / cloud-client mocks here must
 * carry the full surface every module under test imports.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setSecureKeyBackendForTesting } from "../security/secure-keys.js";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

let registeredInbox:
  | { status: "registered"; address: string; id: string }
  | { status: "unregistered" }
  | { status: "unavailable" };

let lastResolveOpts: { fresh?: boolean };

let storedKeys: Record<string, string>;

let emailAddressListResult:
  | { ok: true; addresses: Array<{ id: string; address: string }> }
  | { ok: false; detail: string; status: number };

let cloudStatusResponse:
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; body: unknown };

let cloudFetchCalls: string[];

let invalidatedChannels: string[];

// ---------------------------------------------------------------------------
// Mocks — must be declared before importing the modules under test
// ---------------------------------------------------------------------------

mock.module("./registered-inbox.js", () => ({
  resolveRegisteredInbox: async (opts?: { fresh?: boolean }) => {
    lastResolveOpts = opts ?? {};
    return registeredInbox;
  },
  listEmailAddresses: async () => emailAddressListResult,
  invalidateRegisteredInboxCache: () => {},
}));

mock.module("../cloud/client.js", () => ({
  CadetCloudClient: {
    create: async () =>
      cloudStatusResponse === null
        ? null
        : {
            cloudAssistantId: "asst_1",
            fetch: async (url: string) => {
              cloudFetchCalls.push(url);
              return {
                ok: cloudStatusResponse.ok,
                status: cloudStatusResponse.status,
                json: async () => cloudStatusResponse.body,
              };
            },
          },
  },
}));

mock.module("../daemon/handlers/config-channels.js", () => ({
  getReadinessService: () => ({
    invalidateChannel: (channel: string) => {
      invalidatedChannels.push(channel);
    },
  }),
}));

import { NotFoundError, UnauthorizedError } from "../runtime/routes/errors.js";
import { credentialKey } from "../security/credential-key.js";
import { getEmailStatus } from "./cloud.js";
import {
  invalidateEmailReadinessForCredentialChange,
  resolveConfiguredEmailService,
} from "./email-service.js";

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

afterEach(() => {
  setSecureKeyBackendForTesting(undefined);
});

beforeEach(() => {
  registeredInbox = { status: "unregistered" };
  lastResolveOpts = {};
  storedKeys = useMemorySecureKeys();
  emailAddressListResult = {
    ok: true,
    addresses: [{ id: "ea_1", address: "bot@mycadet.bot" }],
  };
  cloudStatusResponse = { ok: true, status: 200, body: cloudStatusBody };
  cloudFetchCalls = [];
  invalidatedChannels = [];
});

describe("resolveConfiguredEmailService", () => {
  test("reports the registered inbox as cadet even with provider credentials stored", async () => {
    registeredInbox = {
      status: "registered",
      address: "bot@mycadet.bot",
      id: "ea_1",
    };
    storedKeys[credentialKey("resend", "api_key")] = "sk-value";

    expect(await resolveConfiguredEmailService()).toBe("cadet");
  });

  test("reports the credential-backed provider when no inbox is registered", async () => {
    storedKeys[credentialKey("resend", "api_key")] = "sk-value";

    expect(await resolveConfiguredEmailService()).toBe("resend");
  });

  test("falls through to a provider credential when the platform is unreachable", async () => {
    registeredInbox = { status: "unavailable" };
    storedKeys[credentialKey("mailgun", "api_key")] = "sk-value";

    expect(await resolveConfiguredEmailService()).toBe("mailgun");
  });

  test("returns undefined when nothing is configured", async () => {
    expect(await resolveConfiguredEmailService()).toBeUndefined();
  });

  test("forwards fresh to the registered-inbox resolver", async () => {
    await resolveConfiguredEmailService({ fresh: true });

    expect(lastResolveOpts.fresh).toBe(true);
  });
});

describe("getEmailStatus", () => {
  test("reports the registered inbox with its cloud status fields", async () => {
    registeredInbox = {
      status: "registered",
      address: "bot@mycadet.bot",
      id: "ea_1",
    };
    const result = await getEmailStatus();

    expect(result.provider).toBe("cadet");
    expect(result.address).toBe("bot@mycadet.bot");
    expect(result.status).toBe("active");
    expect(result.created_at).toBe("2026-01-01T00:00:00Z");
    expect(result.usage).toEqual(cloudStatusBody.usage);
    expect(cloudFetchCalls).toEqual([
      "/v1/assistants/asst_1/email-addresses/ea_1/status/",
    ]);
  });

  test("reports a credential-backed provider with the same shape, never querying the cloud", async () => {
    storedKeys[credentialKey("resend", "api_key")] = "sk-value";

    const result = await getEmailStatus();

    expect(result.provider).toBe("resend");
    expect(result.status).toBe("configured");
    expect(result.address).toBeUndefined();
    expect(cloudFetchCalls).toEqual([]);
  });

  test("raises when nothing is configured", async () => {
    await expect(getEmailStatus()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("raises when the cadet path lists no addresses", async () => {
    registeredInbox = {
      status: "registered",
      address: "bot@mycadet.bot",
      id: "ea_1",
    };
    emailAddressListResult = { ok: true, addresses: [] };

    await expect(getEmailStatus()).rejects.toBeInstanceOf(NotFoundError);
  });

  test("raises on a cloud listing failure", async () => {
    registeredInbox = {
      status: "registered",
      address: "bot@mycadet.bot",
      id: "ea_1",
    };
    emailAddressListResult = { ok: false, detail: "cloud down", status: 503 };

    await expect(getEmailStatus()).rejects.toMatchObject({
      code: "LIST_FAILED",
    });
  });

  test("raises on a cloud status fetch failure", async () => {
    registeredInbox = {
      status: "registered",
      address: "bot@mycadet.bot",
      id: "ea_1",
    };
    cloudStatusResponse = {
      ok: false,
      status: 503,
      body: { detail: "cloud unavailable" },
    };

    await expect(getEmailStatus()).rejects.toMatchObject({
      code: "STATUS_FAILED",
    });
  });
});

describe("invalidateEmailReadinessForCredentialChange", () => {
  test("invalidates the email channel for each provider credential", async () => {
    await invalidateEmailReadinessForCredentialChange("resend");
    await invalidateEmailReadinessForCredentialChange("mailgun");

    expect(invalidatedChannels).toEqual(["email", "email"]);
  });

  test("ignores services outside the email provider catalog", async () => {
    await invalidateEmailReadinessForCredentialChange("telegram");
    await invalidateEmailReadinessForCredentialChange("slack_channel");

    expect(invalidatedChannels).toEqual([]);
  });
});
