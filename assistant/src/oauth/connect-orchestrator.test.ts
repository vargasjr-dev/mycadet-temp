import { beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { oauthProviders } from "../persistence/schema/oauth.js";

await initializeDb();

// ---------------------------------------------------------------------------
// Mocks — must be set up BEFORE importing the module under test
// ---------------------------------------------------------------------------

// Track calls to prepareOAuth2Flow and startOAuth2Flow
let lastPrepareArgs: { config: unknown; options: unknown } | null = null;
let lastStartArgs: {
  config: unknown;
  callbacks: unknown;
  options: unknown;
} | null = null;

let mockPrepareResult: {
  authorizeUrl: string;
  state: string;
  completion: Promise<{
    tokens: { accessToken: string; refreshToken?: string };
    grantedScopes: string[];
    rawTokenResponse: Record<string, unknown>;
  }>;
} = {
  authorizeUrl: "https://provider.example.com/authorize?prepared",
  state: "mock-state-123",
  completion: new Promise(() => {}), // never resolves by default
};

let mockStartResult: {
  tokens: { accessToken: string; refreshToken?: string };
  grantedScopes: string[];
  rawTokenResponse: Record<string, unknown>;
} = {
  tokens: { accessToken: "mock-access-token" },
  grantedScopes: ["read", "write"],
  rawTokenResponse: { access_token: "mock-access-token" },
};

mock.module("../security/oauth2.js", () => ({
  prepareOAuth2Flow: async (config: unknown, options: unknown) => {
    lastPrepareArgs = { config, options };
    return mockPrepareResult;
  },
  startOAuth2Flow: async (
    config: unknown,
    callbacks: unknown,
    options: unknown,
  ) => {
    lastStartArgs = { config, callbacks, options };
    return mockStartResult;
  },
}));

// Mock identity verifier — returns a stable account identifier
let mockIdentityResult: string | undefined = "user@example.com";

mock.module("./identity-verifier.js", () => ({
  verifyIdentity: async () => mockIdentityResult,
}));

// Mock token persistence — just returns the accountInfo
mock.module("./token-persistence.js", () => ({
  storeOAuth2Tokens: async (params: { parsedAccountIdentifier?: string }) => ({
    accountInfo: params.parsedAccountIdentifier ?? undefined,
  }),
}));

// No scope policy mock needed — scope validation has been removed.
// The orchestrator uses requestedScopes directly or falls back to defaultScopes.

type ProviderRow = typeof oauthProviders.$inferInsert;
function seedProvider(row: ProviderRow) {
  getDb().insert(oauthProviders).values(row).run();
}
// Import module under test AFTER mocks are in place
// ---------------------------------------------------------------------------

import { setConfig } from "../__tests__/helpers/set-config.js";
import { orchestrateOAuthConnect } from "./connect-orchestrator.js";

/** Seed `ingress.publicBaseUrl` in the real workspace config. */
function setPublicBaseUrl(url: string): void {
  setConfig("ingress", { publicBaseUrl: url });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProviderRow(
  overrides: Partial<ProviderRow> & { provider: string },
): ProviderRow {
  const now = Date.now();
  return {
    authorizeUrl: "https://provider.example.com/authorize",
    tokenExchangeUrl: "https://provider.example.com/token",
    refreshUrl: null,
    tokenEndpointAuthMethod: "client_secret_post",
    tokenExchangeBodyFormat: "form",
    userinfoUrl: null,
    baseUrl: null,
    defaultScopes: '["openid","email"]',
    availableScopes: null,
    scopeSeparator: " ",
    authorizeParams: null,
    pingUrl: null,
    pingMethod: null,
    pingHeaders: null,
    pingBody: null,
    revokeUrl: null,
    revokeBodyTemplate: null,

    displayLabel: null,
    description: null,
    dashboardUrl: null,
    clientIdPlaceholder: null,
    requiresClientSecret: 1,
    loopbackPort: null,
    injectionTemplates: null,
    appType: null,
    setupNotes: null,
    identityUrl: null,
    identityMethod: null,
    identityHeaders: null,
    identityBody: null,
    identityResponsePaths: null,
    identityFormat: null,
    identityOkField: null,
    responseOkField: null,

    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Shared provider definitions used across tests
// ---------------------------------------------------------------------------
// Reset state between tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  lastPrepareArgs = null;
  lastStartArgs = null;
  setPublicBaseUrl("");
  mockIdentityResult = "user@example.com";
  getDb().delete(oauthProviders).run();
  mockPrepareResult = {
    authorizeUrl: "https://provider.example.com/authorize?prepared",
    state: "mock-state-123",
    completion: new Promise(() => {}),
  };

  mockStartResult = {
    tokens: { accessToken: "mock-access-token" },
    grantedScopes: ["read", "write"],
    rawTokenResponse: { access_token: "mock-access-token" },
  };
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("orchestrateOAuthConnect — transport selection", () => {
  // -------------------------------------------------------------------------
  // Deferred (non-interactive) path
  // -------------------------------------------------------------------------

  describe("deferred (non-interactive) flow", () => {
    test('callbackTransport: "loopback" → passes loopback options to prepareOAuth2Flow', async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(true);

      // Verify prepareOAuth2Flow received loopback options
      expect(lastPrepareArgs).not.toBeNull();
      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test('callbackTransport: "gateway" → passes gateway options to prepareOAuth2Flow', async () => {
      setPublicBaseUrl("https://gw.example.com");

      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "gateway",
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(true);

      expect(lastPrepareArgs).not.toBeNull();
      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "gateway",
      });
    });

    test("callbackTransport omitted → defaults to loopback", async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        // callbackTransport intentionally omitted
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(true);

      expect(lastPrepareArgs).not.toBeNull();
      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test("gateway without ingress configured → returns error", async () => {
      setPublicBaseUrl(""); // no ingress

      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "gateway",
      });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error).toContain("public ingress URL");
    });

    test("loopback without ingress configured → succeeds", async () => {
      setPublicBaseUrl(""); // no ingress

      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Interactive path
  // -------------------------------------------------------------------------

  describe("interactive flow", () => {
    test('callbackTransport: "loopback" → passes loopback options to startOAuth2Flow', async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "loopback",
        openUrl: () => {},
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(false);

      expect(lastStartArgs).not.toBeNull();
      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test('callbackTransport: "gateway" → passes gateway options to startOAuth2Flow', async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "gateway",
        openUrl: () => {},
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(false);

      expect(lastStartArgs).not.toBeNull();
      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "gateway",
      });
    });

    test("callbackTransport omitted → defaults to loopback", async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        openUrl: () => {},
        // callbackTransport intentionally omitted
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.deferred).toBe(false);

      expect(lastStartArgs).not.toBeNull();
      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });
  });

  // -------------------------------------------------------------------------
  // Provider x transport matrix — verifies the rule is universal
  // -------------------------------------------------------------------------

  describe("provider x transport matrix", () => {
    test("Google + loopback → loopback transport with Google loopbackPort", async () => {
      await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test("Google + gateway → gateway transport", async () => {
      setPublicBaseUrl("https://gw.example.com");

      await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "gateway",
      });

      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "gateway",
      });
    });

    test("Outlook + loopback → loopback transport with Outlook loopbackPort", async () => {
      await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17334,
      });
    });

    test("Outlook + gateway → gateway transport", async () => {
      setPublicBaseUrl("https://gw.example.com");

      await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "gateway",
      });

      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "gateway",
      });
    });

    test("Google + loopback (interactive) → loopback transport", async () => {
      await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "loopback",
        openUrl: () => {},
      });

      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test("Google + gateway (interactive) → gateway transport", async () => {
      await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "gateway",
        openUrl: () => {},
      });

      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "gateway",
      });
    });

    test("Outlook + loopback (interactive) → loopback transport with Outlook loopbackPort", async () => {
      await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "loopback",
        openUrl: () => {},
      });

      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17334,
      });
    });

    test("Outlook + gateway (interactive) → gateway transport", async () => {
      await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "gateway",
        openUrl: () => {},
      });

      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "gateway",
      });
    });
  });

  // -------------------------------------------------------------------------
  // Backward compatibility
  // -------------------------------------------------------------------------

  describe("backward compatibility", () => {
    test("missing callbackTransport defaults to loopback (deferred, Google)", async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
      });

      expect(result.success).toBe(true);
      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test("missing callbackTransport defaults to loopback (deferred, Outlook)", async () => {
      const result = await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: false,
      });

      expect(result.success).toBe(true);
      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17334,
      });
    });

    test("missing callbackTransport defaults to loopback (interactive, Google)", async () => {
      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        openUrl: () => {},
      });

      expect(result.success).toBe(true);
      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17321,
      });
    });

    test("missing callbackTransport defaults to loopback (interactive, Outlook)", async () => {
      const result = await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: true,
        openUrl: () => {},
      });

      expect(result.success).toBe(true);
      expect(lastStartArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: 17334,
      });
    });
  });

  // -------------------------------------------------------------------------
  // Error cases
  // -------------------------------------------------------------------------

  describe("error cases", () => {
    test("gateway without ingress (deferred, Google) → returns error", async () => {
      setPublicBaseUrl("");

      const result = await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "gateway",
      });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error).toContain("public ingress URL");
      // prepareOAuth2Flow should NOT have been called
      expect(lastPrepareArgs).toBeNull();
    });

    test("gateway without ingress (deferred, Outlook) → returns error", async () => {
      setPublicBaseUrl("");

      const result = await orchestrateOAuthConnect({
        service: "outlook",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "gateway",
      });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error).toContain("public ingress URL");
      expect(lastPrepareArgs).toBeNull();
    });

    test("unknown provider → returns error", async () => {
      // No provider registered in the mock store

      const result = await orchestrateOAuthConnect({
        service: "unknown-provider",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error).toContain("No OAuth provider registered");
      expect(result.error).toContain("unknown-provider");
    });
  });

  // -------------------------------------------------------------------------
  // Provider without loopbackPort
  // -------------------------------------------------------------------------

  describe("provider without loopbackPort", () => {
    test("loopback transport passes undefined loopbackPort when provider has none", async () => {
      seedProvider(
        makeProviderRow({
          provider: "custom",
          loopbackPort: null, // no fixed port
        }),
      );

      await orchestrateOAuthConnect({
        service: "custom",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(lastPrepareArgs!.options).toEqual({
        callbackTransport: "loopback",
        loopbackPort: undefined,
      });
    });
  });

  // -------------------------------------------------------------------------
  // Scope separator propagation
  // -------------------------------------------------------------------------

  describe("scope separator propagation", () => {
    test("comma separator from providerRow propagates to oauthConfig (deferred)", async () => {
      seedProvider(
        makeProviderRow({
          provider: "custom-linear",
          scopeSeparator: ",",
        }),
      );

      await orchestrateOAuthConnect({
        service: "custom-linear",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(lastPrepareArgs).not.toBeNull();
      const capturedConfig = z
        .looseObject({ scopeSeparator: z.string() })
        .parse(lastPrepareArgs!.config);
      expect(capturedConfig.scopeSeparator).toBe(",");
    });

    test("space separator (default) from providerRow propagates to oauthConfig (deferred)", async () => {
      await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: false,
        callbackTransport: "loopback",
      });

      expect(lastPrepareArgs).not.toBeNull();
      const capturedConfig = z
        .looseObject({ scopeSeparator: z.string() })
        .parse(lastPrepareArgs!.config);
      expect(capturedConfig.scopeSeparator).toBe(" ");
    });

    test("comma separator from providerRow propagates to oauthConfig (interactive)", async () => {
      seedProvider(
        makeProviderRow({
          provider: "custom-linear",
          scopeSeparator: ",",
        }),
      );

      await orchestrateOAuthConnect({
        service: "custom-linear",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "loopback",
        openUrl: () => {},
      });

      expect(lastStartArgs).not.toBeNull();
      const capturedConfig = z
        .looseObject({ scopeSeparator: z.string() })
        .parse(lastStartArgs!.config);
      expect(capturedConfig.scopeSeparator).toBe(",");
    });

    test("space separator from providerRow propagates to oauthConfig (interactive)", async () => {
      await orchestrateOAuthConnect({
        service: "google",
        clientId: "client-id",
        isInteractive: true,
        callbackTransport: "loopback",
        openUrl: () => {},
      });

      expect(lastStartArgs).not.toBeNull();
      const capturedConfig = z
        .looseObject({ scopeSeparator: z.string() })
        .parse(lastStartArgs!.config);
      expect(capturedConfig.scopeSeparator).toBe(" ");
    });
  });
});
