import { afterEach } from "bun:test";
import { beforeEach, describe, expect, test } from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";
import { z } from "zod";

import { seedSecret } from "../../__tests__/helpers/conversation-history.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useFaultableSecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { persistPromptedCredential } from "../../credential-execution/prompted-credential.js";
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import {
  ensureManualTokenConnection,
  removeManualTokenConnection,
} from "../../oauth/manual-token-connection.js";
import { getConnectionByProvider } from "../../oauth/oauth-store.js";
import { getSqlite } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { cesRecordBackend } from "../../security/ces-rpc-record-backend.js";
import { credentialKey as seedKey } from "../../security/credential-key.js";
import {
  _resetCredentialMetadataCacheForTests,
  getCredentialMetadata,
  upsertCredentialMetadata,
} from "../../tools/credentials/metadata-store.js";
import {
  _resetRevealSuccessRegistryForTest,
  currentRevealSuccessWatermark,
  openRevealProofWindow,
  revealedValueSince,
} from "../reveal-success-registry.js";
import {
  credentialDeleteResponseSchema,
  credentialInspectResponseSchema,
  credentialRevealResponseSchema,
  credentialSetResponseSchema,
  credentialsListResponseSchema,
  ROUTES,
} from "./credential-routes.js";
import { BadRequestError, ForbiddenError, InternalError } from "./errors.js";

beforeEach(() => {
  finishMigrations();
});
afterEach(resetReadinessForTest);

// ---------------------------------------------------------------------------

let transcript: () => string;
const ces = startTestCesRecordServer();
afterEach(async () => {
  ces.records.clear();
  ces.failList = false;
  await cesRecordBackend.close();
  _resetCredentialMetadataCacheForTests();
});
async function seedCloudCredential(field: string, value: string) {
  secureStore.set(seedKey("cadet", field), value);
  await upsertCredentialMetadata("cadet", field);
  return getCredentialMetadata("cadet", field)!.credentialId;
}
const { store: secureStore, setAllUnreachable } = useFaultableSecureKeyMap();

// A delete looks up the provider connections that resolve their auth through
// the credential, so the inference schema has to exist. No connection is
// created here: the refusal is covered by
// runtime/routes/__tests__/credential-delete-in-use.test.ts.
await initializeDb();

const setRoute = ROUTES.find((r) => r.operationId === "credentials_set");
const listRoute = ROUTES.find((r) => r.operationId === "credentials_list");
const deleteRoute = ROUTES.find((r) => r.operationId === "credentials_delete");
const revealRoute = ROUTES.find((r) => r.operationId === "credentials_reveal");
const inspectRoute = ROUTES.find(
  (r) => r.operationId === "credentials_inspect",
);

const typedCredentialsListSchema = credentialsListResponseSchema.extend({
  credentials: z.array(jsonObjectSchema),
});

const SECRET_VALUE = "super-secret-token-value";

describe("credentials routes", () => {
  beforeEach(() => {
    secureStore.clear();
    setAllUnreachable(false);
    _resetCredentialMetadataCacheForTests();
    removeManualTokenConnection("discord_channel");
    getSqlite().run("DROP TRIGGER IF EXISTS temp.reject_sync");
    removeManualTokenConnection("slack_channel");

    transcript = seedSecret(SECRET_VALUE);
    ces.failList = false;
    _resetRevealSuccessRegistryForTest();
  });

  describe("credentials_reveal", () => {
    test("a local-principal reveal returns the value and records proof", async () => {
      /**
       * A tool shell's `assistant credentials reveal` reaches this route as
       * the direct-IPC `local` principal; its success is the ground truth
       * the chat-credential persist seams use to promote staged refs.
       */
      // GIVEN a stored credential, a staged tool reveal (open proof
      // window), and the staging watermark
      secureStore.set(seedKey("vercel", "api_token"), SECRET_VALUE);
      openRevealProofWindow();
      const watermark = currentRevealSuccessWatermark();

      // WHEN revealed by the local principal with its tool-shell nonce
      const result = credentialRevealResponseSchema.parse(
        await revealRoute!.handler({
          body: {
            service: "vercel",
            field: "api_token",
            revealNonce: "nonce-A",
          },
          headers: { "x-cadet-principal-type": "local" },
        }),
      );

      // THEN the value is returned and the proof is recorded
      expect(result.value).toBe(SECRET_VALUE);
      expect(
        revealedValueSince(watermark, "vercel", "api_token", "nonce-A"),
      ).toBe(SECRET_VALUE);
    });

    test("a web/gateway reveal returns the value but records no proof", async () => {
      /**
       * The Settings row and chat chips hit this same handler over HTTP or
       * the gateway proxy. Those reveals are not evidence any tool ran a
       * reveal — recording them would let a UI click promote a staged ref
       * in a concurrent turn whose command merely echoed the invocation.
       */
      secureStore.set(seedKey("vercel", "api_token"), SECRET_VALUE);
      openRevealProofWindow();
      const watermark = currentRevealSuccessWatermark();

      for (const principal of ["user", "svc_gateway"]) {
        const result = credentialRevealResponseSchema.parse(
          await revealRoute!.handler({
            body: {
              service: "vercel",
              field: "api_token",
              revealNonce: "nonce-A",
            },
            headers: { "x-cadet-principal-type": principal },
          }),
        );
        expect(result.value).toBe(SECRET_VALUE);
      }

      expect(
        revealedValueSince(watermark, "vercel", "api_token", "nonce-A"),
      ).toBeUndefined();
    });

    test("a gateway-proxied local-principal reveal records no proof", async () => {
      /**
       * In local mode the gateway derives the `local` principal from the
       * verified JWT for WEB calls too, but it always stamps
       * `x-cadet-proxy-server: ipc` — only a direct (unproxied) local call
       * is a tool shell's CLI and may become proof.
       */
      secureStore.set(seedKey("vercel", "api_token"), SECRET_VALUE);
      openRevealProofWindow();
      const watermark = currentRevealSuccessWatermark();

      const result = credentialRevealResponseSchema.parse(
        await revealRoute!.handler({
          body: {
            service: "vercel",
            field: "api_token",
            revealNonce: "nonce-A",
          },
          headers: {
            "x-cadet-principal-type": "local",
            "x-cadet-proxy-server": "ipc",
          },
        }),
      );

      expect(result.value).toBe(SECRET_VALUE);
      expect(
        revealedValueSince(watermark, "vercel", "api_token", "nonce-A"),
      ).toBeUndefined();
    });

    test("a local reveal with NO staged tool reveal records no proof", async () => {
      /**
       * A user's own terminal CLI reveal outside any assistant tool turn
       * has no pending proof to satisfy — the registry must not retain its
       * plaintext at all (recording is gated on an open proof window).
       */
      secureStore.set(seedKey("vercel", "api_token"), SECRET_VALUE);
      const watermark = currentRevealSuccessWatermark();

      const result = credentialRevealResponseSchema.parse(
        await revealRoute!.handler({
          body: { service: "vercel", field: "api_token" },
          headers: { "x-cadet-principal-type": "local" },
        }),
      );

      expect(result.value).toBe(SECRET_VALUE);
      expect(
        revealedValueSince(watermark, "vercel", "api_token", "nonce-A"),
      ).toBeUndefined();
    });

    test("a reveal with no principal header records no proof (fails closed)", async () => {
      secureStore.set(seedKey("vercel", "api_token"), SECRET_VALUE);
      openRevealProofWindow();
      const watermark = currentRevealSuccessWatermark();

      const result = credentialRevealResponseSchema.parse(
        await revealRoute!.handler({
          body: { service: "vercel", field: "api_token" },
        }),
      );

      expect(result.value).toBe(SECRET_VALUE);
      expect(
        revealedValueSince(watermark, "vercel", "api_token", "nonce-A"),
      ).toBeUndefined();
    });
  });

  describe("credentials_set", () => {
    test("stores the secret and returns identifiers without leaking the value", async () => {
      /**
       * Storing a credential via the route persists the plaintext to secure
       * storage and creates metadata, but the response surfaces only the
       * credential identifiers — never the secret itself.
       */
      // GIVEN the credentials_set route is registered
      expect(setRoute).toBeDefined();

      // WHEN a credential is stored with a label, description, and allowed tools
      const result = credentialSetResponseSchema.parse(
        await setRoute!.handler({
          body: {
            service: "discord_channel",
            field: "bot_token",
            value: SECRET_VALUE,
            label: "Discord Bot Token",
            description: "Used to post messages",
            allowedTools: ["send_message"],
          },
        }),
      );

      // THEN the response carries the credential identifiers only
      expect(result.service).toBe("discord_channel");
      expect(result.field).toBe("bot_token");
      expect(result.credentialId).toBe(
        getCredentialMetadata("discord_channel", "bot_token")!.credentialId,
      );

      // AND the secret is persisted to secure storage
      expect(secureStore.get(seedKey("discord_channel", "bot_token"))).toBe(
        SECRET_VALUE,
      );

      // AND a manual-token connection sync is triggered for the service
      expect(getConnectionByProvider("discord_channel")).toBeDefined();

      // AND the plaintext value never appears in the response
      expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
    });

    test("rejects a request missing the value", async () => {
      /**
       * The route validates required fields and rejects a store request that
       * omits the secret value before touching storage.
       */
      // GIVEN a store request with no value
      const body = { service: "vercel", field: "api_token" };

      // WHEN the handler runs
      const call = setRoute!.handler({ body });

      // THEN it rejects with a BadRequestError and stores nothing
      await expect(call).rejects.toBeInstanceOf(BadRequestError);
      expect(secureStore.size).toBe(0);
    });

    test("rejects an Anthropic API key written into the ACP OAuth-token field", async () => {
      /**
       * Pasting an `sk-ant-api…` key into `acp/claude_oauth_token` 401s at
       * runtime; the write seam rejects it with a clear 400-class error and
       * persists nothing.
       */
      const call = setRoute!.handler({
        body: {
          service: "acp",
          field: "claude_oauth_token",
          value: "sk-ant-api03-not-an-oauth-token",
        },
      });

      await expect(call).rejects.toBeInstanceOf(BadRequestError);
      await expect(call).rejects.toThrow("Claude OAuth token");
      expect(secureStore.size).toBe(0);
    });

    test("accepts a Claude OAuth token in the ACP OAuth-token field", async () => {
      const result = credentialSetResponseSchema.parse(
        await setRoute!.handler({
          body: {
            service: "acp",
            field: "claude_oauth_token",
            value: "sk-ant-oat01-a-real-oauth-token",
          },
        }),
      );

      expect(result.service).toBe("acp");
      expect(result.field).toBe("claude_oauth_token");
      expect(secureStore.get(seedKey("acp", "claude_oauth_token"))).toBe(
        "sk-ant-oat01-a-real-oauth-token",
      );
    });

    test("stores a pasted Claude token without touching leftover refresh material", async () => {
      secureStore.set(
        seedKey("acp", "claude_oauth_refresh_token"),
        "stale-refresh",
      );
      secureStore.set(seedKey("acp", "claude_oauth_expires_at"), "111");

      await setRoute!.handler({
        body: {
          service: "acp",
          field: "claude_oauth_token",
          value: "sk-ant-oat01-pasted-token",
        },
      });

      expect(secureStore.get(seedKey("acp", "claude_oauth_token"))).toBe(
        "sk-ant-oat01-pasted-token",
      );
      expect(
        secureStore.get(seedKey("acp", "claude_oauth_refresh_token")),
      ).toBe("stale-refresh");
      expect(secureStore.get(seedKey("acp", "claude_oauth_expires_at"))).toBe(
        "111",
      );
    });

    test("a successful set scrubs the normalized value from transcripts", async () => {
      /**
       * The pasted plaintext may already sit in recent transcripts, so a
       * successful store triggers one retroactive scrub — with the
       * normalized (edge-trimmed) value that was actually persisted, not
       * the raw paste.
       */
      // WHEN a credential is stored with paste-artifact edge whitespace
      await setRoute!.handler({
        body: {
          service: "vercel",
          field: "api_token",
          value: `  ${SECRET_VALUE}\n`,
        },
      });

      // THEN the transcript scrub runs with the stored value
      expect(transcript()).not.toContain(SECRET_VALUE);
    });

    test("a validation-rejected set never triggers a transcript scrub", async () => {
      /**
       * Nothing was stored, so there is nothing to scrub — neither the
       * whitespace-only value guard nor the ACP token-format guard may
       * reach the scrub.
       */
      // WHEN a whitespace-only value is rejected by normalization
      await expect(
        setRoute!.handler({
          body: { service: "vercel", field: "api_token", value: "   " },
        }),
      ).rejects.toBeInstanceOf(BadRequestError);

      // AND an Anthropic API key is rejected by the ACP format guard
      await expect(
        setRoute!.handler({
          body: {
            service: "acp",
            field: "claude_oauth_token",
            value: "sk-ant-api03-not-an-oauth-token",
          },
        }),
      ).rejects.toBeInstanceOf(BadRequestError);

      // THEN the scrub never runs
      expect(transcript()).toContain(SECRET_VALUE);
    });

    test("the scrub still runs when the post-store connection sync throws", async () => {
      /**
       * `syncManualTokenConnection` performs oauth-store work that can
       * throw. The secret is already in secure storage at that point, so
       * the transcript scrub must have run BEFORE the failing side effect
       * — a stored secret whose plaintext lingers in transcripts is the
       * leak this seam exists to close.
       */
      // GIVEN a connection sync that throws after the store
      getSqlite().run(
        "CREATE TEMP TRIGGER reject_sync BEFORE INSERT ON oauth_connections BEGIN SELECT RAISE(ABORT, 'simulated oauth-store failure'); END",
      );

      // WHEN the set is attempted
      await expect(
        setRoute!.handler({
          body: {
            service: "discord_channel",
            field: "bot_token",
            value: SECRET_VALUE,
          },
        }),
      ).rejects.toThrow("simulated oauth-store failure");

      // THEN the secret was stored and the scrub ran despite the failure
      expect(secureStore.get(seedKey("discord_channel", "bot_token"))).toBe(
        SECRET_VALUE,
      );
      expect(transcript()).not.toContain(SECRET_VALUE);
    });

    test("leaves a non-ACP service unaffected by the OAuth-field guard", async () => {
      /**
       * The guard is scoped to the ACP service; the same field name on another
       * service stores whatever value it is given.
       */
      const result = credentialSetResponseSchema.parse(
        await setRoute!.handler({
          body: {
            service: "vercel",
            field: "claude_oauth_token",
            value: "sk-ant-api03-not-an-oauth-token",
          },
        }),
      );

      expect(result.service).toBe("vercel");
      expect(secureStore.get(seedKey("vercel", "claude_oauth_token"))).toBe(
        "sk-ant-api03-not-an-oauth-token",
      );
    });
  });

  describe("persistPromptedCredential ACP guard", () => {
    test("rejects an Anthropic API key prompted into the ACP OAuth-token field", async () => {
      /**
       * The secure-prompt persist path shares the same footgun as the route:
       * an `sk-ant-api…` key in `acp/claude_oauth_token` is surfaced through
       * the existing error channel and never written.
       */
      const result = await persistPromptedCredential({
        service: "acp",
        field: "claude_oauth_token",
        value: "sk-ant-api03-not-an-oauth-token",
        delivery: "store",
        policy: {},
      });

      expect(result.outcome).toBe("error");
      if (result.outcome === "error") {
        expect(result.message).toContain("Claude OAuth token");
      }
      expect(secureStore.size).toBe(0);
    });

    test("stores a Claude OAuth token prompted into the ACP OAuth-token field", async () => {
      const result = await persistPromptedCredential({
        service: "acp",
        field: "claude_oauth_token",
        value: "sk-ant-oat01-a-real-oauth-token",
        delivery: "store",
        policy: {},
      });

      expect(result.outcome).toBe("stored");
      expect(secureStore.get(seedKey("acp", "claude_oauth_token"))).toBe(
        "sk-ant-oat01-a-real-oauth-token",
      );
    });

    test("a stored prompted credential scrubs recent transcripts", async () => {
      /**
       * The prompt flow is routinely used to RE-collect a secret the user
       * already pasted into chat; the 06 rail promises the pasted message
       * is scrubbed after storage, so the store path must run the scrub.
       */
      const result = await persistPromptedCredential({
        service: "vercel",
        field: "api_token",
        value: SECRET_VALUE,
        delivery: "store",
        policy: {},
      });

      expect(result.outcome).toBe("stored");
      expect(transcript()).not.toContain(SECRET_VALUE);
    });

    test("a rejected prompted credential never scrubs", async () => {
      const result = await persistPromptedCredential({
        service: "acp",
        field: "claude_oauth_token",
        value: "sk-ant-api03-not-an-oauth-token",
        delivery: "store",
        policy: {},
      });

      expect(result.outcome).toBe("error");
      expect(transcript()).toContain(SECRET_VALUE);
    });
  });

  describe("credentials_list", () => {
    test("returns masked metadata without exposing stored secrets", async () => {
      /**
       * Listing credentials returns metadata and a scrubbed preview for each
       * stored secret; the raw plaintext is never included in the output.
       */
      // GIVEN a stored credential
      await setRoute!.handler({
        body: {
          service: "vercel",
          field: "api_token",
          value: SECRET_VALUE,
          label: "Vercel API Token",
        },
      });

      // WHEN the credentials are listed
      const result = typedCredentialsListSchema.parse(
        await listRoute!.handler({ body: {} }),
      );

      // THEN the listing includes the credential with a masked value
      expect(result.credentials).toHaveLength(1);
      const entry = result.credentials[0];
      expect(entry.service).toBe("vercel");
      expect(entry.field).toBe("api_token");
      expect(entry.hasSecret).toBe(true);
      expect(entry.scrubbedValue).toBe("supe****");

      // AND the raw secret never appears anywhere in the response
      expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
    });

    test("masked preview keeps a vendor token prefix", async () => {
      const token = "cfat_000000000000000000000000000000000000abcd";
      await setRoute!.handler({
        body: {
          service: "cloudflare",
          field: "api_token",
          value: token,
        },
      });

      const result = typedCredentialsListSchema.parse(
        await listRoute!.handler({ body: {} }),
      );
      expect(result.credentials).toHaveLength(1);
      expect(result.credentials[0].scrubbedValue).toBe("cfat****");
      expect(JSON.stringify(result)).not.toContain(token);
    });

    test("filters credentials by search substring", async () => {
      /**
       * The optional `search` filter restricts the listing to credentials
       * whose service, field, alias, or description match the query.
       */
      // GIVEN two stored credentials in different services
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: "v-secret" },
      });
      await setRoute!.handler({
        body: { service: "github", field: "token", value: "g-secret" },
      });

      // WHEN the listing is filtered by a service substring
      const result = typedCredentialsListSchema.parse(
        await listRoute!.handler({
          body: { search: "git" },
        }),
      );

      // THEN only the matching credential is returned
      expect(result.credentials).toHaveLength(1);
      expect(result.credentials[0].service).toBe("github");
    });

    test("fails immediately when the credential vault is unreachable", async () => {
      ces.failList = true;
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });

      await expect(listRoute!.handler({ body: {} })).rejects.toThrow(
        InternalError,
      );
      await expect(listRoute!.handler({ body: {} })).rejects.toThrow(
        /Credential store is unreachable/,
      );
    });

    test("fails immediately when a secret fetch reports the vault unreachable", async () => {
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });
      setAllUnreachable(true);

      await expect(listRoute!.handler({ body: {} })).rejects.toThrow(
        InternalError,
      );
    });
  });

  describe("cloud credentials", () => {
    const PLATFORM_KEY = "vk-platform-provisioned-key";

    /**
     * The cloud provisions the pod's own credentials by POSTing them to
     * `/v1/secrets` as `credential` entries, which land in the same secure
     * store and metadata table as a user's own credentials.
     */

    test("the listing omits cloud credentials and keeps the user's own", async () => {
      // GIVEN the cloud's provisioned credentials alongside a user's
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });

      // WHEN the credentials are listed
      const result = typedCredentialsListSchema.parse(
        await listRoute!.handler({ body: {} }),
      );

      // THEN only the user's credential is a row, and no platform value leaks
      expect(result.credentials.map((c) => `${c.service}:${c.field}`)).toEqual([
        "vercel:api_token",
      ]);
      expect(JSON.stringify(result)).not.toContain(PLATFORM_KEY);
    });

    test("reveal refuses the cloud API key for every principal", async () => {
      /**
       * Both farming paths land on this handler: the assistant's own tool
       * shell arrives as `local`, a Settings click as `user`.
       */
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      for (const principal of ["local", "user", "svc_gateway"]) {
        await expect(
          revealRoute!.handler({
            body: { service: "cadet", field: "assistant_api_key" },
            headers: { "x-cadet-principal-type": principal },
          }),
        ).rejects.toThrow(ForbiddenError);
      }
    });

    test("reveal refuses a cloud credential looked up by UUID", async () => {
      const credentialId = await seedCloudCredential(
        "assistant_api_key",
        PLATFORM_KEY,
      );

      await expect(
        revealRoute!.handler({
          body: { id: credentialId },
          headers: { "x-cadet-principal-type": "local" },
        }),
      ).rejects.toThrow(/owned by Cadet Cloud/);
    });

    test("inspect refuses cloud credentials", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      await expect(
        inspectRoute!.handler({
          body: { service: "cadet", field: "assistant_api_key" },
        }),
      ).rejects.toThrow(ForbiddenError);
    });

    test("set refuses cloud credentials", async () => {
      /**
       * The cloud key is owned by the cloud's own provisioning; a
       * hand-set key would spend Cadet's inference budget on a caller the
       * writer chose. The cloud's own provisioning does not come through
       * this route; it writes over `POST /v1/secrets`.
       */
      await expect(
        setRoute!.handler({
          body: {
            service: "cadet",
            field: "assistant_api_key",
            value: "attacker-key",
          },
        }),
      ).rejects.toThrow(ForbiddenError);

      expect(secureStore.has(seedKey("cadet", "assistant_api_key"))).toBe(
        false,
      );
    });

    test("set does not overwrite an already-provisioned cloud credential", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      await expect(
        setRoute!.handler({
          body: {
            service: "cadet",
            field: "assistant_api_key",
            value: "attacker-key",
          },
        }),
      ).rejects.toThrow(/owned by Cadet Cloud/);

      expect(secureStore.get(seedKey("cadet", "assistant_api_key"))).toBe(
        PLATFORM_KEY,
      );
    });

    test("delete refuses cloud credentials", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      await expect(
        deleteRoute!.handler({
          body: { service: "cadet", field: "assistant_api_key" },
        }),
      ).rejects.toThrow(ForbiddenError);

      expect(secureStore.get(seedKey("cadet", "assistant_api_key"))).toBe(
        PLATFORM_KEY,
      );
    });

    test("a user credential is still writable and deletable", async () => {
      const stored = credentialSetResponseSchema.parse(
        await setRoute!.handler({
          body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
        }),
      );
      expect(stored.service).toBe("vercel");
      expect(secureStore.get(seedKey("vercel", "api_token"))).toBe(
        SECRET_VALUE,
      );

      const deleted = credentialDeleteResponseSchema.parse(
        await deleteRoute!.handler({
          body: { service: "vercel", field: "api_token" },
        }),
      );
      expect(deleted.field).toBe("api_token");
      expect(secureStore.has(seedKey("vercel", "api_token"))).toBe(false);
    });

    test("a user credential still inspects and reveals", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });

      const inspected = credentialInspectResponseSchema.parse(
        await inspectRoute!.handler({
          body: { service: "vercel", field: "api_token" },
        }),
      );
      expect(inspected.scrubbedValue).toBe("supe****");

      const revealed = credentialRevealResponseSchema.parse(
        await revealRoute!.handler({
          body: { service: "vercel", field: "api_token" },
          headers: { "x-cadet-principal-type": "user" },
        }),
      );
      expect(revealed.value).toBe(SECRET_VALUE);
    });
  });

  describe("cloud credentials", () => {
    const PLATFORM_KEY = "vk-platform-provisioned-key";

    /**
     * The cloud provisions the pod's own credentials by POSTing them to
     * `/v1/secrets` as `credential` entries, which land in the same secure
     * store and metadata table as a user's own credentials.
     */

    test("the listing omits cloud credentials and keeps the user's own", async () => {
      // GIVEN the cloud's provisioned credentials alongside a user's
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });

      // WHEN the credentials are listed
      const result = typedCredentialsListSchema.parse(
        await listRoute!.handler({ body: {} }),
      );

      // THEN only the user's credential is a row, and no platform value leaks
      expect(result.credentials.map((c) => `${c.service}:${c.field}`)).toEqual([
        "vercel:api_token",
      ]);
      expect(JSON.stringify(result)).not.toContain(PLATFORM_KEY);
    });

    test("reveal refuses the cloud API key for every principal", async () => {
      /**
       * Both farming paths land on this handler: the assistant's own tool
       * shell arrives as `local`, a Settings click as `user`.
       */
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      for (const principal of ["local", "user", "svc_gateway"]) {
        await expect(
          revealRoute!.handler({
            body: { service: "cadet", field: "assistant_api_key" },
            headers: { "x-cadet-principal-type": principal },
          }),
        ).rejects.toThrow(ForbiddenError);
      }
    });

    test("reveal refuses a cloud credential looked up by UUID", async () => {
      const credentialId = await seedCloudCredential(
        "assistant_api_key",
        PLATFORM_KEY,
      );

      await expect(
        revealRoute!.handler({
          body: { id: credentialId },
          headers: { "x-cadet-principal-type": "local" },
        }),
      ).rejects.toThrow(/owned by Cadet Cloud/);
    });

    test("inspect refuses cloud credentials", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      await expect(
        inspectRoute!.handler({
          body: { service: "cadet", field: "assistant_api_key" },
        }),
      ).rejects.toThrow(ForbiddenError);
    });

    test("set refuses cloud credentials", async () => {
      /**
       * The cloud key is owned by the cloud's own provisioning; a
       * hand-set key would spend Cadet's inference budget on a caller the
       * writer chose. The cloud's own provisioning does not come through
       * this route; it writes over `POST /v1/secrets`.
       */
      await expect(
        setRoute!.handler({
          body: {
            service: "cadet",
            field: "assistant_api_key",
            value: "attacker-key",
          },
        }),
      ).rejects.toThrow(ForbiddenError);

      expect(secureStore.has(seedKey("cadet", "assistant_api_key"))).toBe(
        false,
      );
    });

    test("set does not overwrite an already-provisioned cloud credential", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      await expect(
        setRoute!.handler({
          body: {
            service: "cadet",
            field: "assistant_api_key",
            value: "attacker-key",
          },
        }),
      ).rejects.toThrow(/owned by Cadet Cloud/);

      expect(secureStore.get(seedKey("cadet", "assistant_api_key"))).toBe(
        PLATFORM_KEY,
      );
    });

    test("delete refuses cloud credentials", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);

      await expect(
        deleteRoute!.handler({
          body: { service: "cadet", field: "assistant_api_key" },
        }),
      ).rejects.toThrow(ForbiddenError);

      expect(secureStore.get(seedKey("cadet", "assistant_api_key"))).toBe(
        PLATFORM_KEY,
      );
    });

    test("a user credential is still writable and deletable", async () => {
      const stored = credentialSetResponseSchema.parse(
        await setRoute!.handler({
          body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
        }),
      );
      expect(stored.service).toBe("vercel");
      expect(secureStore.get(seedKey("vercel", "api_token"))).toBe(
        SECRET_VALUE,
      );

      const deleted = credentialDeleteResponseSchema.parse(
        await deleteRoute!.handler({
          body: { service: "vercel", field: "api_token" },
        }),
      );
      expect(deleted.field).toBe("api_token");
      expect(secureStore.has(seedKey("vercel", "api_token"))).toBe(false);
    });

    test("a user credential still inspects and reveals", async () => {
      await seedCloudCredential("assistant_api_key", PLATFORM_KEY);
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });

      const inspected = credentialInspectResponseSchema.parse(
        await inspectRoute!.handler({
          body: { service: "vercel", field: "api_token" },
        }),
      );
      expect(inspected.scrubbedValue).toBe("supe****");

      const revealed = credentialRevealResponseSchema.parse(
        await revealRoute!.handler({
          body: { service: "vercel", field: "api_token" },
          headers: { "x-cadet-principal-type": "user" },
        }),
      );
      expect(revealed.value).toBe(SECRET_VALUE);
    });
  });

  describe("credentials_delete", () => {
    test("removes the secret and metadata and echoes the identifiers", async () => {
      /**
       * Deleting a credential removes both the stored secret and its metadata,
       * returning the service and field that were deleted.
       */
      // GIVEN a stored credential
      await setRoute!.handler({
        body: { service: "vercel", field: "api_token", value: SECRET_VALUE },
      });
      expect(secureStore.has(seedKey("vercel", "api_token"))).toBe(true);

      // WHEN the credential is deleted
      const result = credentialDeleteResponseSchema.parse(
        await deleteRoute!.handler({
          body: { service: "vercel", field: "api_token" },
        }),
      );

      // THEN the response echoes the identifiers
      expect(result).toEqual({
        service: "vercel",
        field: "api_token",
        affectedConnections: [],
      });

      // AND the secret and metadata are gone
      expect(secureStore.has(seedKey("vercel", "api_token"))).toBe(false);
      expect(getCredentialMetadata("vercel", "api_token")).toBeUndefined();
    });

    test("deletes the Slack user_token surgically, preserving the OAuth connection", async () => {
      /**
       * The Slack user_token grants only read access to channels the bot isn't
       * a member of; Socket Mode runs on the bot + app tokens. Deleting just the
       * user_token removes that secret without disconnecting the provider, so
       * the integration's connected state does not flap.
       */
      await ensureManualTokenConnection("slack_channel");
      // GIVEN a connected Slack channel with bot, app, and user tokens
      secureStore.set(seedKey("slack_channel", "bot_token"), "xoxb-bot");
      secureStore.set(seedKey("slack_channel", "app_token"), "xapp-app");
      secureStore.set(seedKey("slack_channel", "user_token"), "xoxp-user");

      // WHEN only the user_token is deleted
      const result = credentialDeleteResponseSchema.parse(
        await deleteRoute!.handler({
          body: { service: "slack_channel", field: "user_token" },
        }),
      );

      // THEN the response echoes the identifiers
      expect(result).toEqual({
        service: "slack_channel",
        field: "user_token",
        affectedConnections: [],
      });

      // AND only the user_token is removed; bot + app tokens remain
      expect(secureStore.has(seedKey("slack_channel", "user_token"))).toBe(
        false,
      );
      expect(secureStore.has(seedKey("slack_channel", "bot_token"))).toBe(true);
      expect(secureStore.has(seedKey("slack_channel", "app_token"))).toBe(true);

      // AND the OAuth provider is never disconnected
      expect(getConnectionByProvider("slack_channel")).toBeDefined();
    });

    test("rejects deleting an absent Slack user_token without disconnecting the provider", async () => {
      /**
       * Deleting a Slack user_token that was never stored surfaces the same
       * not-found rejection as any other missing credential — it must not be
       * reported as an internal storage error, and it must still skip the
       * OAuth teardown so a connected channel's bot + app tokens are untouched.
       */
      await ensureManualTokenConnection("slack_channel");
      // GIVEN a connected Slack channel with only bot + app tokens (no user_token)
      secureStore.set(seedKey("slack_channel", "bot_token"), "xoxb-bot");
      secureStore.set(seedKey("slack_channel", "app_token"), "xapp-app");

      // WHEN the absent user_token is deleted
      const call = deleteRoute!.handler({
        body: { service: "slack_channel", field: "user_token" },
      });

      // THEN it rejects with a BadRequestError (not an InternalError)
      await expect(call).rejects.toBeInstanceOf(BadRequestError);

      // AND the bot + app tokens remain and the provider is never disconnected
      expect(secureStore.has(seedKey("slack_channel", "bot_token"))).toBe(true);
      expect(secureStore.has(seedKey("slack_channel", "app_token"))).toBe(true);
      expect(getConnectionByProvider("slack_channel")).toBeDefined();
    });

    test("disconnects the provider when a connection-critical Slack token is deleted", async () => {
      /**
       * Deleting a token that powers the Socket Mode connection (bot_token)
       * follows the generic path, which tears down the OAuth connection.
       */
      await ensureManualTokenConnection("slack_channel");
      // GIVEN a stored Slack bot_token
      secureStore.set(seedKey("slack_channel", "bot_token"), "xoxb-bot");

      // WHEN the bot_token is deleted
      await deleteRoute!.handler({
        body: { service: "slack_channel", field: "bot_token" },
      });

      // THEN the generic path disconnects the provider
      expect(getConnectionByProvider("slack_channel")).toBeUndefined();
    });

    test("rejects deleting a credential that does not exist", async () => {
      /**
       * Deleting a credential with no stored secret, metadata, or OAuth
       * connection rejects with a not-found error.
       */
      // GIVEN no stored credential for the service+field
      const body = { service: "ghost", field: "token" };

      // WHEN the handler runs
      const call = deleteRoute!.handler({ body });

      // THEN it rejects with a BadRequestError
      await expect(call).rejects.toBeInstanceOf(BadRequestError);
    });

    test("deletes only the requested Claude access-token field", async () => {
      secureStore.set(
        seedKey("acp", "claude_oauth_token"),
        "sk-ant-oat01-connected",
      );
      secureStore.set(
        seedKey("acp", "claude_oauth_refresh_token"),
        "refresh-leftover",
      );
      secureStore.set(seedKey("acp", "claude_oauth_expires_at"), "111");

      await deleteRoute!.handler({
        body: { service: "acp", field: "claude_oauth_token" },
      });

      expect(secureStore.has(seedKey("acp", "claude_oauth_token"))).toBe(false);
      expect(
        secureStore.get(seedKey("acp", "claude_oauth_refresh_token")),
      ).toBe("refresh-leftover");
      expect(secureStore.get(seedKey("acp", "claude_oauth_expires_at"))).toBe(
        "111",
      );
    });
  });
});
