import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import { useOAuthConnections } from "../__tests__/helpers/oauth-connections.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { getDb } from "../persistence/db-connection.js";
import { oauthConnections } from "../persistence/schema/oauth.js";
import { credentialKey } from "../security/credential-key.js";
import {
  formatNoConnectionError,
  resolveEffectiveBaseUrl,
  resolveOAuthConnection,
  resolveOAuthConnectionWithMeta,
  resolveTokenHeader,
} from "./connection-resolver.js";
import { getConnectionByProvider } from "./oauth-store.js";
import { UserOAuthConnection } from "./user-oauth-connection.js";

const { keys, app, connect, seedProvider } = useOAuthConnections();

function seed(
  rows: { id: string; accountInfo: string; grantedScopes: string }[],
) {
  getDb().delete(oauthConnections).run();
  rows.forEach((row, i) =>
    connect({
      ...row,
      oauthAppId: "app-1",
      provider: "google",
      createdAt: 100 - i,
      updatedAt: 100 - i,
    }),
  );
}
function setupDefaults() {
  app("google", "app-1", "client-1");
  seed([
    { id: "conn-1", accountInfo: "user@example.com", grantedScopes: "[]" },
  ]);
}
// ---------------------------------------------------------------------------

describe("resolveOAuthConnection", () => {
  beforeEach(() => {
    setupDefaults();
  });

  test("returns UserOAuthConnection for a stored Google account", async () => {
    const result = await resolveOAuthConnection("google");
    expect(result).toBeInstanceOf(UserOAuthConnection);
    expect(result.id).toBe("conn-1");
    expect(result.provider).toBe("google");
  });

  test("narrows by clientId when provided", async () => {
    const result = await resolveOAuthConnection("google", {
      clientId: "client-1",
    });
    expect(result).toBeInstanceOf(UserOAuthConnection);
    expect(result.id).toBe("conn-1");
  });

  test("returns no credential when clientId does not match", async () => {
    await expect(
      resolveOAuthConnection("google", {
        clientId: "wrong-client",
      }),
    ).rejects.toThrow(/No active OAuth connection found/);
  });

  test("reconciles manual-token providers before exact account lookup", async () => {
    seedProvider("telegram");
    keys[credentialKey("telegram", "bot_token")] = "telegram-test-token";
    keys[credentialKey("telegram", "webhook_secret")] = "secret";
    setConfig("telegram", { botUsername: "example_bot" });

    const result = await resolveOAuthConnection("telegram", {
      account: "@example_bot",
    });

    const stored = getConnectionByProvider("telegram");
    expect(stored?.accountInfo).toBe("@example_bot");
    expect(result).toBeInstanceOf(UserOAuthConnection);
    expect(stored?.id).toBe(result.id);
  });
});

describe("resolveOAuthConnection scope-awareness", () => {
  const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
  const GMAIL_FULL_ACCESS_SCOPE = "https://mail.google.com/";
  const CALENDAR_ONLY = [
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/userinfo.email",
  ];
  const FULL_BUNDLE = [GMAIL_SCOPE, ...CALENDAR_ONLY];

  beforeEach(() => {
    setupDefaults();
  });

  test("rejects when granted scopes are known and missing the requirement", async () => {
    getDb()
      .update(oauthConnections)
      .set({ grantedScopes: JSON.stringify(CALENDAR_ONLY) })
      .run();

    await expect(
      resolveOAuthConnection("google", { requiredScopes: [GMAIL_SCOPE] }),
    ).rejects.toThrow(/missing required access/);
  });

  test("treats full Gmail access as covering Gmail read access", async () => {
    getDb()
      .update(oauthConnections)
      .set({ grantedScopes: JSON.stringify([GMAIL_FULL_ACCESS_SCOPE]) })
      .run();

    const result = await resolveOAuthConnection("google", {
      requiredScopes: [GMAIL_SCOPE],
    });
    expect(result).toBeInstanceOf(UserOAuthConnection);
  });

  test("unknown granted scopes never block", async () => {
    getDb()
      .update(oauthConnections)
      .set({ grantedScopes: JSON.stringify([]) })
      .run();

    const result = await resolveOAuthConnection("google", {
      requiredScopes: [GMAIL_SCOPE],
    });
    expect(result).toBeInstanceOf(UserOAuthConnection);
  });

  test("picks an older scope-satisfying connection over a newer narrow one", async () => {
    // Newest first (matching the store's ordering): a Calendar-only row, then
    // an older row that carries the Gmail scope. The narrow row must not win.
    seed([
      {
        id: "cal-only",

        accountInfo: "user@example.com",
        grantedScopes: JSON.stringify(CALENDAR_ONLY),
      },
      {
        id: "full",

        accountInfo: "user@example.com",
        grantedScopes: JSON.stringify(FULL_BUNDLE),
      },
    ]);

    const result = await resolveOAuthConnection("google", {
      requiredScopes: [GMAIL_SCOPE],
    });
    expect(result).toBeInstanceOf(UserOAuthConnection);
    expect(result.id).toBe("full");
  });
});

describe("resolveOAuthConnectionWithMeta multi-account visibility", () => {
  beforeEach(() => {
    setupDefaults();
  });

  test("multiple connections + no account surfaces ambiguity and the selected label", async () => {
    seed([
      {
        id: "conn-personal",

        accountInfo: "user@example.com",
        grantedScopes: JSON.stringify([]),
      },
      {
        id: "conn-work",

        accountInfo: "work@example.com",
        grantedScopes: JSON.stringify([]),
      },
    ]);

    const { connection, ambiguous, allAccounts } =
      await resolveOAuthConnectionWithMeta("google");

    expect(ambiguous).toBe(true);
    expect(allAccounts).toEqual(["user@example.com", "work@example.com"]);
    expect(connection).toBeInstanceOf(UserOAuthConnection);
    expect(connection.id).toBe("conn-personal");
    expect(connection.accountInfo).toBe("user@example.com");
  });

  test("account passed disambiguates and clears the warning", async () => {
    seed([
      {
        id: "conn-work",

        accountInfo: "work@example.com",
        grantedScopes: JSON.stringify([]),
      },
    ]);

    const { ambiguous, connection } = await resolveOAuthConnectionWithMeta(
      "google",
      { account: "work@example.com" },
    );

    expect(ambiguous).toBe(false);
    expect(connection.id).toBe("conn-work");
  });

  test("single connection is never ambiguous", async () => {
    const { ambiguous, allAccounts } =
      await resolveOAuthConnectionWithMeta("google");

    expect(ambiguous).toBe(false);
    expect(allAccounts).toEqual(["user@example.com"]);
  });
});

describe("no-match error lists available accounts", () => {
  beforeEach(() => {
    setupDefaults();
  });

  test("names the provider's active accounts when the requested account misses", async () => {
    seed([
      {
        id: "conn-personal",

        accountInfo: "user@example.com",
        grantedScopes: JSON.stringify([]),
      },
      {
        id: "conn-work",

        accountInfo: "other@example.org",
        grantedScopes: JSON.stringify([]),
      },
    ]);

    let message = "";
    try {
      await resolveOAuthConnection("google", {
        account: "missing@example.com",
      });
    } catch (error) {
      assert(error instanceof Error);
      message = error.message;
    }

    expect(message).toContain('account "missing@example.com"');
    expect(message).toContain(
      "Active google connections: user@example.com, other@example.org",
    );
    expect(message).toContain("Check the account spelling.");
  });

  test("zero connections keeps the plain 'needs to be connected' shape", async () => {
    seed([]);

    let message = "";
    try {
      await resolveOAuthConnection("google", {
        account: "missing@example.com",
      });
    } catch (error) {
      assert(error instanceof Error);
      message = error.message;
    }

    expect(message).not.toContain("Active google connections:");
    expect(message).toContain(
      "The google service needs to be connected before it can be used.",
    );
  });
});

describe("formatNoConnectionError", () => {
  test("appends available account labels when the provider has active connections", () => {
    // The requested account is a one-letter misspelling of an active one.
    const message = formatNoConnectionError({
      provider: "outlook",
      account: "usr@example.com",
      availableLabels: ["user@example.com", "other@example.org"],
    });
    expect(message).toBe(
      'No active OAuth connection found for provider "outlook" with account ' +
        '"usr@example.com". Active outlook connections: user@example.com, ' +
        "other@example.org. Check the account spelling.",
    );
  });

  test("keeps the plain message shape when no active connections exist", () => {
    const message = formatNoConnectionError({
      provider: "outlook",
      account: "user@example.com",
      availableLabels: [],
    });
    expect(message).toBe(
      'No active OAuth connection found for provider "outlook" with account ' +
        '"user@example.com". The outlook service needs to be connected before ' +
        "it can be used.",
    );
  });

  test("includes both account and client ID qualifiers when present", () => {
    const message = formatNoConnectionError({
      provider: "outlook",
      account: "user@example.com",
      clientId: "client-1",
      availableLabels: [],
    });
    expect(message).toContain(
      'with account "user@example.com" and client ID "client-1"',
    );
  });
});

describe("resolveEffectiveBaseUrl", () => {
  const fallback = "https://login.salesforce.com";

  test("uses instance_url from JSON-string metadata for Salesforce", () => {
    const metadata = JSON.stringify({
      instance_url: "https://acme.my.salesforce.com",
      issued_at: "1714000000000",
    });
    expect(resolveEffectiveBaseUrl("salesforce", fallback, metadata)).toBe(
      "https://acme.my.salesforce.com",
    );
  });

  test("uses instance_url from already-parsed object metadata", () => {
    const metadata = { instance_url: "https://na162.salesforce.com" };
    expect(resolveEffectiveBaseUrl("salesforce", fallback, metadata)).toBe(
      "https://na162.salesforce.com",
    );
  });

  test("falls back to seed baseUrl when metadata is null", () => {
    expect(resolveEffectiveBaseUrl("salesforce", fallback, null)).toBe(
      fallback,
    );
  });

  test("falls back to seed baseUrl when instance_url is empty string", () => {
    const metadata = JSON.stringify({ instance_url: "" });
    expect(resolveEffectiveBaseUrl("salesforce", fallback, metadata)).toBe(
      fallback,
    );
  });

  test("falls back to seed baseUrl when metadata is unparseable JSON", () => {
    expect(
      resolveEffectiveBaseUrl("salesforce", fallback, "{ not valid json"),
    ).toBe(fallback);
  });

  test("falls back to seed baseUrl when instance_url is the wrong type", () => {
    const metadata = JSON.stringify({ instance_url: 12345 });
    expect(resolveEffectiveBaseUrl("salesforce", fallback, metadata)).toBe(
      fallback,
    );
  });

  test("ignores instance_url for non-Salesforce providers", () => {
    // A different provider whose token response happens to include an
    // instance_url-shaped field MUST NOT have its baseUrl rewritten.
    const metadata = JSON.stringify({
      instance_url: "https://attacker.example.com",
    });
    expect(
      resolveEffectiveBaseUrl(
        "google",
        "https://gmail.googleapis.com/gmail/v1/users/me",
        metadata,
      ),
    ).toBe("https://gmail.googleapis.com/gmail/v1/users/me");
  });
});

describe("resolveTokenHeader", () => {
  const shopify = JSON.stringify([
    {
      hostPattern: "*.myshopify.com",
      injectionType: "header",
      headerName: "X-Shopify-Access-Token",
      valuePrefix: "",
    },
  ]);

  test("returns null when the provider declares no templates", () => {
    expect(resolveTokenHeader(undefined, "https://api.example.com")).toBeNull();
    expect(resolveTokenHeader(null, "https://api.example.com")).toBeNull();
    expect(resolveTokenHeader("[]", "https://api.example.com")).toBeNull();
  });

  test("returns null for malformed JSON", () => {
    expect(
      resolveTokenHeader("{not json", "https://api.example.com"),
    ).toBeNull();
  });

  test("ignores non-header injection templates", () => {
    const query = JSON.stringify([
      {
        hostPattern: "api.example.com",
        injectionType: "query",
        headerName: "",
      },
    ]);
    expect(resolveTokenHeader(query, "https://api.example.com")).toBeNull();
  });

  test("picks the template whose wildcard host pattern matches the base URL", () => {
    const templates = JSON.stringify([
      {
        hostPattern: "api.other.com",
        injectionType: "header",
        headerName: "Authorization",
        valuePrefix: "Bearer ",
      },
      ...JSON.parse(shopify),
    ]);
    expect(
      resolveTokenHeader(templates, "https://example-store.myshopify.com"),
    ).toEqual({ name: "X-Shopify-Access-Token", valuePrefix: "" });
  });

  test("falls back to the first header template when the host cannot be matched", () => {
    // A still-templated base URL is not a parseable URL.
    expect(resolveTokenHeader(shopify, "https://{tenant_host}")).toEqual({
      name: "X-Shopify-Access-Token",
      valuePrefix: "",
    });
  });

  test("preserves the Bot prefix for discord_channel", () => {
    const discord = JSON.stringify([
      {
        hostPattern: "discord.com",
        injectionType: "header",
        headerName: "Authorization",
        valuePrefix: "Bot ",
      },
    ]);
    expect(resolveTokenHeader(discord, "https://discord.com/api")).toEqual({
      name: "Authorization",
      valuePrefix: "Bot ",
    });
  });
});
