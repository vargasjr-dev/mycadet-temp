import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { waitFor } from "../../__tests__/helpers/wait-for.js";
import { _resetSyncAvatarStateForTests } from "../../avatar/sync-avatar.js";
import { findConversation } from "../../daemon/conversation-registry.js";
import { getWorkspacePromptPath } from "../../util/layout.js";
function registerIdle() {
  residents.register("idle", { hasInFlightWork: () => false, dispose() {} });
}
const patches = () =>
  mockHttp()
    .calls()
    .filter((c) => c.method === "PATCH")
    .map((c) => c.body);
import { useConversationRegistry } from "../../__tests__/helpers/conversation-registry.js";
const residents = useConversationRegistry();
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
beforeEach(() => {
  finishMigrations();
});
afterEach(resetReadinessForTest);
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { eq } from "drizzle-orm";

import { useCredentialRecords } from "../../__tests__/helpers/credential-records.js";
import { useFaultableSecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import {
  ACP_OAUTH_EXPIRES_AT_FIELD,
  ACP_OAUTH_REFRESH_TOKEN_FIELD,
  ACP_OAUTH_TOKEN_FIELD,
  ACP_SERVICE,
} from "../../acp/acp-credentials.js";
import {
  getCloudAssistantId,
  getCloudOrganizationId,
  getCloudUserId,
  setCloudAssistantId,
  setCloudOrganizationId,
  setCloudUserId,
} from "../../config/env.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import * as registry from "../../providers/registry.js";
import {
  getProviderRoutingSource,
  initializeProviders,
  listProviders,
} from "../../providers/registry.js";
import { credentialKey } from "../../security/credential-key.js";
import { listCredentialMetadata } from "../../tools/credentials/metadata-store.js";
import { BadRequestError } from "./errors.js";
import { notifyCesOfAssistantApiKeyUpdate, ROUTES } from "./secret-routes.js";

useCredentialRecords();
beforeEach(() => {
  mockHttp().on("api.anthropic.com/v1/models", () =>
    anthropicKeyValid
      ? Response.json({ data: [], has_more: false })
      : Response.json(
          { error: { message: "Invalid API key" } },
          { status: 401 },
        ),
  );
});

// The REAL secure-keys module pinned to a faultable memory backend — the
// tests index the store directly and toggle write failures, same as the old
// inline fake did.
const { store: secureKeyStore, setWritesFail } = useFaultableSecureKeyMap();

const CLOUD_BASE_URL = "https://test-cloud.mycadet.ai";
const ASSISTANT_API_KEY_PATH = credentialKey("cadet", "assistant_api_key");
const MANAGED_PROVIDERS = [
  "anthropic",
  "cadet",
  "openai",
  "gemini",
  "fireworks",
  "together",
  "typesafe",
] as const;

// A delete looks up the provider connections that resolve their auth through
// the credential, so the inference schema has to exist. No connection is
// created here: the refusal is covered by
// the credential-in-use tests.
await initializeDb();

const addRoute = ROUTES.find(
  (r) => r.method === "POST" && r.endpoint === "secrets",
)!;
const deleteRoute = ROUTES.find(
  (r) => r.method === "DELETE" && r.endpoint === "secrets",
)!;

import { seedSecret } from "../../__tests__/helpers/conversation-history.js";
let transcript: () => string;
let anthropicKeyValid: boolean;

function addAcpOauthToken(value: string) {
  return addRoute.handler({
    body: {
      type: "credential",
      name: `${ACP_SERVICE}:${ACP_OAUTH_TOKEN_FIELD}`,
      value,
    },
  });
}

describe("secret routes ACP OAuth-token format guard", () => {
  beforeEach(() => {
    secureKeyStore.clear();
  });

  test("rejects an Anthropic API key with a 400 and does not persist it", async () => {
    await expect(
      addAcpOauthToken("sk-ant-api03-not-an-oauth-token"),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(
      secureKeyStore.get(credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD)),
    ).toBeUndefined();
  });

  test("accepts a Claude OAuth token", async () => {
    const result = await addAcpOauthToken("sk-ant-oat01-valid-oauth-token");
    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(
      secureKeyStore.get(credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD)),
    ).toBe("sk-ant-oat01-valid-oauth-token");
  });

  test("stores a pasted Claude token without touching leftover refresh material", async () => {
    secureKeyStore.set(
      credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD),
      "stale-refresh",
    );
    secureKeyStore.set(
      credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD),
      "111",
    );

    await addAcpOauthToken("sk-ant-oat01-pasted-token");

    expect(
      secureKeyStore.get(credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD)),
    ).toBe("sk-ant-oat01-pasted-token");
    expect(
      secureKeyStore.get(
        credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD),
      ),
    ).toBe("stale-refresh");
    expect(
      secureKeyStore.get(
        credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD),
      ),
    ).toBe("111");
  });

  test("deletes only the requested Claude access-token field", async () => {
    secureKeyStore.set(
      credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD),
      "sk-ant-oat01-connected",
    );
    secureKeyStore.set(
      credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD),
      "refresh-leftover",
    );
    secureKeyStore.set(
      credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD),
      "111",
    );

    await deleteRoute.handler({
      body: {
        type: "credential",
        name: `${ACP_SERVICE}:${ACP_OAUTH_TOKEN_FIELD}`,
      },
    });

    expect(
      secureKeyStore.get(credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD)),
    ).toBeUndefined();
    expect(
      secureKeyStore.get(
        credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD),
      ),
    ).toBe("refresh-leftover");
    expect(
      secureKeyStore.get(
        credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD),
      ),
    ).toBe("111");
  });
});

function addCredential(name: string, value: string) {
  return addRoute.handler({
    body: { type: "credential", name, value },
  });
}

function deleteCredential(name: string) {
  return deleteRoute.handler({
    body: { type: "credential", name },
  });
}

function addApiKey(name: string, value: string) {
  return addRoute.handler({
    body: { type: "api_key", name, value },
  });
}

function deleteApiKey(name: string) {
  return deleteRoute.handler({
    body: { type: "api_key", name },
  });
}

describe("secret routes cloud proxy registry sync", () => {
  afterEach(() => {
    setCloudAssistantId(undefined);
    setCloudOrganizationId(undefined);
    setCloudUserId(undefined);
  });
  beforeEach(async () => {
    secureKeyStore.clear();
    setWritesFail(false);
    setConfig("cloud", { baseUrl: CLOUD_BASE_URL });
    registerIdle();
    _resetSyncAvatarStateForTests();
    mockHttp().on({ method: "PATCH" }, () => Response.json({}));

    getDb()
      .delete(providerConnections)
      .where(eq(providerConnections.name, "openrouter-connection"))
      .run();
    await initializeProviders();
  });

  test("adding cadet:assistant_api_key bootstraps cloud fallback providers immediately", async () => {
    expect(listProviders()).toEqual([]);

    const result = await addCredential(
      "cadet:assistant_api_key",
      "ast-managed-key",
    );

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(secureKeyStore.get(ASSISTANT_API_KEY_PATH)).toBe("ast-managed-key");
    expect(listCredentialMetadata()).toMatchObject([
      { service: "cadet", field: "assistant_api_key" },
    ]);

    const providers = listProviders();
    expect(providers).toHaveLength(MANAGED_PROVIDERS.length);
    for (const provider of MANAGED_PROVIDERS) {
      expect(providers).toContain(provider);
      expect(getProviderRoutingSource(provider)).toBe("cloud-proxy");
    }
  });

  test("the CES key-update notification with no CES client logs a warning", async () => {
    // When getCesClient() is undefined the push is skipped, but the skip must
    // be logged, not dropped silently. Exercise the extracted helper directly
    // with an injected logger.
    const warns: string[] = [];
    const fakeLogger = {
      info: () => {},
      warn: (a: unknown, b?: unknown) => {
        warns.push(typeof a === "string" ? a : String(b));
      },
    };

    await notifyCesOfAssistantApiKeyUpdate(
      "ast-managed-key",
      undefined,
      fakeLogger,
    );

    expect(warns.some((m) => m.includes("no CES client is connected"))).toBe(
      true,
    );
  });

  test("provider API key writes notify live-conversation refresh listeners", async () => {
    await addApiKey("fireworks", "fw-key");

    expect(secureKeyStore.get(credentialKey("fireworks", "api_key"))).toBe(
      "fw-key",
    );
    expect(findConversation("idle")).toBeUndefined();

    registerIdle();
    await deleteApiKey("fireworks");

    expect(findConversation("idle")).toBeUndefined();
  });

  test("deleting a cadet credential is rejected without touching the vault", async () => {
    secureKeyStore.set(ASSISTANT_API_KEY_PATH, "ast-managed-key");
    setCloudAssistantId("asst-1");
    await initializeProviders();

    for (const name of [
      "cadet:assistant_api_key",
      "cadet:webhook_secret",
      "cadet:platform_assistant_id",
    ]) {
      await expect(deleteCredential(name)).rejects.toThrow(
        "Cadet credentials cannot be deleted",
      );
    }

    expect(secureKeyStore.get(ASSISTANT_API_KEY_PATH)).toBe("ast-managed-key");
    expect(getCloudAssistantId()).toBe("asst-1");
    expect(listCredentialMetadata()).toEqual([]);
    expect(findConversation("idle")).toBeDefined();
  });

  test("cloud proxy credential writes notify live-conversation refresh listeners", async () => {
    await addCredential("cadet:assistant_api_key", "ast-managed-key");

    expect(findConversation("idle")).toBeUndefined();
  });

  /**
   * Verifies that rotating a credential refreshes providers for dependent connections.
   */
  test("non-cloud credentials refresh providers when a connection uses them", async () => {
    // GIVEN a non-cloud credential.
    // AND a provider connection references its canonical credential key.
    const now = Date.now();
    getDb()
      .insert(providerConnections)
      .values({
        name: "openrouter-connection",
        provider: "openai",
        auth: JSON.stringify({
          type: "api_key",
          credential: credentialKey("openrouter", "api_key"),
        }),
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // WHEN the credential is rotated.
    await addCredential("openrouter:api_key", "openrouter-key");

    // THEN the provider refresh runs once.
    expect(findConversation("idle")).toBeUndefined();
  });

  /**
   * Verifies that rotating an unused credential does not refresh providers.
   */
  test("non-cloud credentials do not refresh providers when no connection uses them", async () => {
    // GIVEN a non-cloud credential.
    // AND no provider connection references its credential key.
    // WHEN the credential is rotated.
    await addCredential("openrouter:api_key", "openrouter-key");

    // THEN the provider refresh does not run.
    expect(findConversation("idle")).toBeDefined();
  });

  test("storing a cloud registration credential enqueues name and avatar syncs", async () => {
    setCloudAssistantId("asst-1");
    const identity = getWorkspacePromptPath("IDENTITY.md");
    mkdirSync(dirname(identity), { recursive: true });
    writeFileSync(identity, "- **Name:** Jarvis");
    await addCredential("cadet:assistant_api_key", "value");

    await waitFor(() => patches().length >= 2);
    expect(patches()).toContainEqual(
      expect.objectContaining({ name: "Jarvis" }),
    );
    expect(patches()).toContainEqual(
      expect.objectContaining({ avatar_base64: null }),
    );
  });

  test("unrelated credentials do not enqueue platform syncs", async () => {
    await addCredential("openrouter:api_key", "openrouter-key");

    expect(patches()).toEqual([]);
  });

  test("a failed cloud credential write does not enqueue platform syncs", async () => {
    setWritesFail(true);

    await expect(
      addCredential("cadet:assistant_api_key", "ast-managed-key"),
    ).rejects.toThrow("Failed to store credential");

    expect(patches()).toEqual([]);
  });

  test("unknown cadet credentials are rejected without persisting or binding identity", async () => {
    setCloudAssistantId("existing-asst");
    setCloudOrganizationId("existing-org");
    setCloudUserId("existing-user");

    // Identity ids are not credentials at all — they resolve from the
    // assistant_api_key via validate and live in the in-memory identity.
    await expect(
      addCredential("cadet:cloud_assistant_id", "asst-1"),
    ).rejects.toThrow("Unknown cadet credential: cloud_assistant_id");

    expect(
      secureKeyStore.get(credentialKey("cadet", "cloud_assistant_id")),
    ).toBeUndefined();
    expect(listCredentialMetadata()).toMatchObject([]);
    expect(getCloudAssistantId()).toBe("existing-asst");
    expect(getCloudOrganizationId()).toBe("existing-org");
    expect(getCloudUserId()).toBe("existing-user");
    expect(patches()).toEqual([]);
  });

  test("an unknown cadet credential does not delete leftover vault copies", async () => {
    const key = credentialKey("cadet", "cloud_assistant_id");
    secureKeyStore.set(key, "leftover-asst");
    setCloudAssistantId("asst-1");

    await expect(
      addCredential("cadet:cloud_assistant_id", "   "),
    ).rejects.toThrow("Unknown cadet credential: cloud_assistant_id");

    expect(secureKeyStore.get(key)).toBe("leftover-asst");
    expect(getCloudAssistantId()).toBe("asst-1");
    expect(listCredentialMetadata()).toEqual([]);
    expect(patches()).toEqual([]);
  });

  test("storing cadet:assistant_api_key enables cloud proxy", async () => {
    expect(listProviders()).toEqual([]);

    await addCredential("cadet:assistant_api_key", "ast-managed-key");

    const providers = listProviders();
    expect(providers).toHaveLength(MANAGED_PROVIDERS.length);
    for (const provider of MANAGED_PROVIDERS) {
      expect(providers).toContain(provider);
      expect(getProviderRoutingSource(provider)).toBe("cloud-proxy");
    }
  });
});

/**
 * secrets_add (api_key) transcript-scrub seam.
 *
 * A provider API key stored via `assistant keys set` / the secrets API may
 * already sit in recent transcripts. Validates that the route:
 *   - scrubs the stored value, immediately after the
 *     secure-store write
 *   - never scrubs when validation rejects the request (nothing was stored)
 */

const API_KEY_VALUE = "test-api-key-value-1234567890";

describe("secrets_add api_key transcript scrub", () => {
  beforeEach(() => {
    secureKeyStore.clear();
    transcript = seedSecret(API_KEY_VALUE);
    anthropicKeyValid = true;
  });

  test("a successful api_key set scrubs the stored value", async () => {
    const refresh = spyOn(registry, "initializeProviders");
    try {
      const result = await addRoute.handler({
        body: { type: "api_key", name: "fireworks", value: API_KEY_VALUE },
      });

      expect(result).toEqual(
        expect.objectContaining({ success: true, name: "fireworks" }),
      );
      expect(secureKeyStore.get(credentialKey("fireworks", "api_key"))).toBe(
        API_KEY_VALUE,
      );
      expect(transcript()).not.toContain(API_KEY_VALUE);
      // The provider refresh still happens after the scrub.
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      refresh.mockRestore();
    }
  });

  test("an unknown provider is rejected and never triggers a scrub", async () => {
    await expect(
      addRoute.handler({
        body: {
          type: "api_key",
          name: "not-a-real-provider",
          value: API_KEY_VALUE,
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);

    expect(secureKeyStore.size).toBe(0);
    expect(transcript()).toContain(API_KEY_VALUE);
  });

  test("a provider-validation failure stores nothing and never triggers a scrub", async () => {
    anthropicKeyValid = false;

    const result = await addRoute.handler({
      body: { type: "api_key", name: "anthropic", value: API_KEY_VALUE },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        error: "API key is invalid or expired.",
      }),
    );
    expect(secureKeyStore.size).toBe(0);
    expect(transcript()).toContain(API_KEY_VALUE);
  });
});

const CREDENTIAL_VALUE = "synthetic-credential-value-0987654321";

describe("secrets_add credential transcript scrub", () => {
  beforeEach(() => {
    secureKeyStore.clear();
    transcript = seedSecret(CREDENTIAL_VALUE);
    anthropicKeyValid = true;
  });

  test("a successful credential set scrubs the stored value", async () => {
    const result = await addRoute.handler({
      body: {
        type: "credential",
        name: "github:api_token",
        value: CREDENTIAL_VALUE,
      },
    });

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(secureKeyStore.get(credentialKey("github", "api_token"))).toBe(
      CREDENTIAL_VALUE,
    );
    expect(transcript()).not.toContain(CREDENTIAL_VALUE);
  });

  test("an unknown cadet credential is rejected and never triggers a scrub", async () => {
    await expect(
      addRoute.handler({
        body: {
          type: "credential",
          name: "cadet:platform_assistant_id",
          value: "   ",
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);

    expect(secureKeyStore.size).toBe(0);
    expect(transcript()).toContain(CREDENTIAL_VALUE);
  });

  test("a malformed credential name is rejected and never triggers a scrub", async () => {
    await expect(
      addRoute.handler({
        body: {
          type: "credential",
          name: "no-colon-here",
          value: CREDENTIAL_VALUE,
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);

    expect(secureKeyStore.size).toBe(0);
    expect(transcript()).toContain(CREDENTIAL_VALUE);
  });
});
