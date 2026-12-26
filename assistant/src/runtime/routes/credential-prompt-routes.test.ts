import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { z } from "zod";

import { useConversationRegistry } from "../../__tests__/helpers/conversation-registry.js";
import { useCredentialRecords } from "../../__tests__/helpers/credential-records.js";
import { useOAuthConnections } from "../../__tests__/helpers/oauth-connections.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp, useGatewayRequests } from "../../__tests__/requests-mock.js";
import {
  dropAcpConnectCardRaised,
  markAcpConnectCardRaised,
} from "../../acp/acp-connect-card-state.js";
import { resolveChannelCapabilities } from "../../daemon/conversation-runtime-assembly.js";
import { removeManualTokenConnection } from "../../oauth/manual-token-connection.js";
import { getConnectionByProvider } from "../../oauth/oauth-store.js";
import type { SecretPromptResult } from "../../permissions/secret-prompt-types.js";
import { credentialBroker } from "../../tools/credentials/broker.js";
import {
  listCredentialMetadata,
  upsertCredentialMetadata,
} from "../../tools/credentials/metadata-store.js";
import { setBroadcastOverrideForTesting } from "../assistant-event-hub.js";
import { resolvePendingInteraction } from "../pending-interactions.js";
import {
  credentialPromptResponseSchema,
  ROUTES,
} from "./credential-prompt-routes.js";

useCredentialRecords();
const gateway = useGatewayRequests();
let mintParams: unknown;
beforeEach(() => {
  mintParams = undefined;
  gateway.on("create_credential_request", ({ params }) => {
    mintParams = params;
    return secretResult.collectionUrl
      ? {
          ok: true,
          url: secretResult.collectionUrl,
          expiresAt: secretResult.collectionExpiresAt,
        }
      : { ok: false, error: "Unavailable" };
  });
  setBroadcastOverrideForTesting((msg) => {
    if (msg.type !== "secret_request") {
      return;
    }
    capturedSecretParams = { ...msg };
    resolvePendingInteraction(msg.requestId, "answered")?.rpcResolve?.(
      secretResult,
    );
  });
});
afterEach(() => setBroadcastOverrideForTesting());

const { seedProvider, keys: vault } = useOAuthConnections();

// ---------------------------------------------------------------------------
// Mutable mock state (closed over by the mock factories below)
// ---------------------------------------------------------------------------

let capturedSecretParams: Record<string, unknown> | undefined;
let secretResult: SecretPromptResult = {
  value: "secret-value",
  delivery: "store",
};

let transientInjections: Array<{
  service: string;
  field: string;
  value: string;
}>;

// ---------------------------------------------------------------------------
// Mocks for the route's collaborators
// ---------------------------------------------------------------------------

// The REAL secure-keys module pinned to a live memory backend; the set spy
// is pass-through so the write assertions observe the real keys (real
// credentialKey format: "credential/<service>/<field>").

beforeEach(() => {
  const inject = spyOn(credentialBroker, "injectTransient").mockImplementation(
    (service, field, value) => {
      transientInjections.push({ service, field, value });
    },
  );
  restoreInjection = () => inject.mockRestore();
});
let restoreInjection: () => void;
afterEach(() => {
  restoreInjection();
  dropAcpConnectCardRaised("conv-1");
});

const registry = useConversationRegistry();

const promptRoute = ROUTES.find((r) => r.operationId === "credentials_prompt");

/** Seed the real workspace config's one-time-send gate. */
function setAllowOneTimeSend(enabled: boolean): void {
  setConfig("secretDetection", { allowOneTimeSend: enabled });
}

function connectSlack(user?: string) {
  vault["credential/slack_channel/app_token"] = "xapp-test";
  mockHttp().on("slack.com/api/auth.test", () =>
    Response.json({
      ok: true,
      team_id: "T1",
      team: "Acme",
      user_id: "U1",
      user,
    }),
  );
}
describe("credentials/prompt route", () => {
  beforeEach(() => {
    capturedSecretParams = undefined;
    secretResult = { value: "secret-value", delivery: "store" };
    setAllowOneTimeSend(true);
    seedProvider("discord_channel");
    seedProvider("slack_channel");
    setConfig("slack", {});
    removeManualTokenConnection("slack_channel");
    transientInjections = [];
    removeManualTokenConnection("discord_channel");
  });

  test("forwards usageDescription as the prompt purpose and to metadata", async () => {
    /**
     * The CLI `credentials prompt` command exposes `--usage-description`. The
     * route must thread it to the secure prompt (as `purpose`, shown to the
     * user) and persist it to credential metadata (as `usageDescription`).
     */
    // GIVEN the credentials/prompt route is registered
    expect(promptRoute).toBeDefined();

    // WHEN a prompt request carries a usageDescription
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "linear",
          field: "auth_token",
          label: "Linear Auth Token",
          usageDescription: "Needed to read issues",
        },
      }),
    );

    // THEN the prompt is issued with the usageDescription as its purpose
    expect(result.ok).toBe(true);
    expect(capturedSecretParams?.purpose).toBe("Needed to read issues");

    // AND the credential metadata records the usageDescription
    expect(listCredentialMetadata()[0]?.usageDescription).toBe(
      "Needed to read issues",
    );
  });

  test("omits purpose when usageDescription is not provided", async () => {
    /**
     * usageDescription is optional, so a prompt without it must not invent a
     * purpose or a metadata usageDescription.
     */
    // GIVEN a prompt request with no usageDescription
    // WHEN the route handles it
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "github",
          field: "pat",
          label: "GitHub PAT",
        },
      }),
    );

    // THEN no purpose is forwarded to the prompt
    expect(result.ok).toBe(true);
    expect(capturedSecretParams?.purpose).toBeUndefined();

    // AND no usageDescription is written to metadata
    expect(listCredentialMetadata()[0]?.usageDescription).toBeUndefined();
  });

  test("stores a non-slack credential to secure storage and reports the value as received", async () => {
    /**
     * The default delivery persists the value to secure storage and runs the
     * manual-token connection sync. The message must name the outcome (the
     * value is in hand) so a bare `ok: true` cannot be misread as "the prompt
     * opened".
     */
    // GIVEN a standard store-delivery prompt for a non-slack credential
    // WHEN the route handles it
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "discord_channel",
          field: "bot_token",
          label: "Discord Bot Token",
        },
      }),
    );

    // THEN the value is written to secure storage
    expect(result.ok).toBe(true);
    expect(vault["credential/discord_channel/bot_token"]).toBe("secret-value");

    // AND the manual token connection is synced for the service
    expect(getConnectionByProvider("discord_channel")).toBeDefined();

    // AND the message reports the credential as received and stored
    expect(result.message).toContain(
      "Credential received from the user and stored as discord_channel/bot_token.",
    );
  });

  test("every successful outcome states that the prompt has closed", async () => {
    /**
     * The prompt blocks until answered, so a caller reads the result only once
     * the secure input is gone. Every success path states the close, not just
     * the plain vault write, so the result cannot be read as "the prompt is
     * open, paste it there".
     */
    const closed = "The secure prompt has closed.";

    // GIVEN a plain vault write
    const stored = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN it reports the prompt as closed
    expect(stored.message).toContain(closed);

    // GIVEN a one-time send instead
    secretResult = { value: "secret-value", delivery: "transient_send" };
    const transient = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN it reports the prompt as closed too
    expect(transient.message).toContain(closed);

    // GIVEN a Slack channel token, whose status line owns the outcome summary
    secretResult = { value: "secret-value", delivery: "store" };
    connectSlack();
    const slack = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "slack_channel",
          field: "bot_token",
          label: "Slack Bot Token",
        },
      }),
    );

    // THEN the close notice rides along with the connection status
    expect(slack.message).toContain("Slack channel connected to Acme.");
    expect(slack.message).toContain(closed);
  });

  test("connects the channel when a slack_channel token is provided", async () => {
    /**
     * Slack channel tokens must route through the Slack channel config so the
     * channel actually connects, and the route surfaces the connection status
     * to the CLI via `message`.
     */
    // GIVEN the Slack channel config reports a successful connection
    connectSlack("acmebot");

    // WHEN a slack_channel bot_token is submitted
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "slack_channel",
          field: "bot_token",
          label: "Slack Bot Token",
        },
      }),
    );

    expect(
      mockHttp()
        .calls()
        .find((call) => call.url.endsWith("/auth.test"))?.headers.Authorization,
    ).toBe("Bearer secret-value");
    expect(vault["credential/slack_channel/bot_token"]).toBe("secret-value");

    // AND the connection status is surfaced as the response message
    expect(result.ok).toBe(true);
    expect(result.message).toContain(
      "Slack channel connected to Acme (@acmebot).",
    );
  });

  test("surfaces the warning when a slack_channel connection is incomplete", async () => {
    /**
     * When only one of the required Slack tokens is present the config returns a
     * warning instead of a connection; the route surfaces it so the user knows
     * to provide the remaining token.
     */
    // GIVEN the Slack channel config reports an incomplete connection
    secretResult = { value: "xapp-test", delivery: "store" };

    // WHEN a slack_channel app_token is submitted
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "slack_channel",
          field: "app_token",
          label: "Slack App Token",
        },
      }),
    );

    // THEN the warning is surfaced as the response message
    expect(result.ok).toBe(true);
    expect(result.message).toContain(
      "App token stored but bot token is missing",
    );
  });

  test("fails when the slack_channel config rejects the token", async () => {
    /**
     * A failed Slack configuration (e.g. invalid_auth) must surface as an error
     * rather than silently storing an unusable token.
     */
    // GIVEN the Slack channel config rejects the token
    mockHttp().on("slack.com/api/auth.test", () =>
      Response.json({ ok: false, error: "invalid_auth" }),
    );

    // WHEN a slack_channel bot_token is submitted
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "slack_channel",
          field: "bot_token",
          label: "Slack Bot Token",
        },
      }),
    );

    // THEN the route returns the configuration error
    expect(result.ok).toBe(false);
    expect(result.error).toContain("invalid_auth");
  });

  test("injects a one-time credential without persisting it", async () => {
    /**
     * One-time-send delivery hands the value to the broker for the next
     * operation and must never write it to secure storage.
     */
    // GIVEN one-time send is enabled and the user chose transient delivery
    setAllowOneTimeSend(true);
    secretResult = { value: "secret-value", delivery: "transient_send" };

    // WHEN a non-slack credential is submitted for one-time use
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN the value is injected into the broker, not secure storage
    expect(transientInjections).toEqual([
      { service: "stripe", field: "api_key", value: "secret-value" },
    ]);
    expect(vault).toEqual({});

    // AND the response message notes the value was not saved
    expect(result.ok).toBe(true);
    expect(result.message).toContain("One-time credential provided");
  });

  test("rejects one-time send when it is disabled in config", async () => {
    /**
     * Transient delivery requires the secretDetection.allowOneTimeSend config
     * flag; otherwise the value is rejected rather than injected.
     */
    // GIVEN one-time send is disabled and the user chose transient delivery
    setAllowOneTimeSend(false);
    secretResult = { value: "secret-value", delivery: "transient_send" };

    // WHEN a credential is submitted for one-time use
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN the request is rejected and nothing is injected
    expect(result.ok).toBe(false);
    expect(result.error).toContain("one-time send is not enabled");
    expect(transientInjections).toEqual([]);
  });

  test("rejects one-time send for slack_channel credentials", async () => {
    /**
     * Slack channel tokens must be saved so the channel can connect; a one-time
     * send for them is rejected.
     */
    // GIVEN the user chose transient delivery for a slack_channel token
    secretResult = { value: "secret-value", delivery: "transient_send" };

    // WHEN a slack_channel bot_token is submitted for one-time use
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "slack_channel",
          field: "bot_token",
          label: "Slack Bot Token",
        },
      }),
    );

    // THEN the request is rejected without injecting or connecting
    expect(result.ok).toBe(false);
    expect(result.error).toContain("must be saved to secure storage");
    expect(transientInjections).toEqual([]);
    expect(mockHttp().calls()).toEqual([]);
  });

  test("omitting allowed-tools/-domains forwards undefined so an existing policy is preserved", async () => {
    /**
     * Rotating an existing credential without policy flags must not wipe its
     * allowed tools/domains. The route forwards `undefined` (not `[]`) for
     * omitted flags so the metadata store's partial-update path leaves the
     * existing policy untouched.
     */
    // GIVEN a credential already exists with an allowed-tools policy
    await upsertCredentialMetadata("github", "pat", {
      allowedTools: ["bash"],
      allowedDomains: ["github.com"],
    });

    // WHEN it is re-prompted without allowed-tools or allowed-domains
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "github",
          field: "pat",
          label: "GitHub PAT",
        },
      }),
    );

    // THEN both policy lists are preserved
    expect(result.ok).toBe(true);
    expect(listCredentialMetadata()[0]).toBeDefined();
    expect(listCredentialMetadata()[0]!.allowedTools).toEqual(["bash"]);
    expect(listCredentialMetadata()[0]!.allowedDomains).toEqual(["github.com"]);
  });

  test("flags an explicit user cancel distinctly from a failure", async () => {
    /**
     * A user dismissing the secure prompt is a valid flow, not an error. The
     * route must mark it `cancelled: true` (so the CLI can exit with the
     * user-interrupt convention) and must not persist anything.
     */
    // GIVEN the prompt resolves with no value because the user cancelled
    secretResult = { value: null, delivery: "store", reason: "cancelled" };

    // WHEN the route handles the prompt
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN the outcome is flagged as a cancel, not a generic error
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBe(true);
    expect(result.error).toBe("Cancelled by the user");

    // AND nothing was written to secure storage
    expect(vault).toEqual({});
  });

  test("reports a timeout as a failure, not a cancel", async () => {
    /**
     * A prompt that times out (no response in the permission window) is a real
     * failure — it must NOT be flagged as a user cancel, so the CLI keeps the
     * error exit code for it.
     */
    // GIVEN the prompt resolves with no value because it timed out
    secretResult = { value: null, delivery: "store", reason: "timed_out" };

    // WHEN the route handles the prompt
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN it is a plain failure with no cancel flag
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBeUndefined();
    expect(result.error).toBe("The credential prompt timed out");
  });

  test("reports an undeliverable prompt as a failure, not a cancel", async () => {
    /**
     * When no connected client can render a secure prompt the value is null due
     * to a delivery failure — this stays a hard error and is never a cancel.
     */
    registry.register("conv-1", {
      channelCapabilities: resolveChannelCapabilities("telegram"),
    });
    secretResult = {
      value: null,
      delivery: "store",
      error: "unsupported_channel",
    };

    // WHEN the route handles a conversation-scoped prompt
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
          conversationId: "conv-1",
        },
      }),
    );

    // THEN it is a plain failure with no cancel flag
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBeUndefined();
    expect(result.error).toBe(
      "This conversation's channel does not support secure credential entry",
    );
  });

  test("names the missing conversation when a headless prompt cannot be delivered", async () => {
    /**
     * With no conversationId the failure is not about a channel: no client can
     * render the card at all. The model-facing text must say so and steer to
     * the in-app credentials page, never to pasting the value into chat.
     */
    // GIVEN a conversation-less prompt that could not mint a collection link
    secretResult = {
      value: null,
      delivery: "store",
      error: "unsupported_channel",
    };

    // WHEN the route handles a prompt with no conversationId
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: { service: "stripe", field: "api_key", label: "Stripe API Key" },
      }),
    );

    // THEN it fails fast with headless-specific guidance
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBeUndefined();
    expect(result.error).toContain("No conversation is attached");
    expect(result.error).toContain("Settings > Credentials");
    expect(result.error).toContain("Never ask them to paste it into chat");
  });

  test("returns a pending collection link for unsupported channels when minted", async () => {
    /**
     * When the channel cannot render the secure prompt but the gateway minted
     * a one-time collection link, the route reports a PENDING non-success
     * (nothing is stored yet — `ok` must stay false so the CLI's exit-0 =
     * stored contract holds) carrying the link for the model to relay. The
     * policy is NOT applied at mint time: it travels through the prompt
     * params onto the gateway row and is applied at redemption, so an
     * unredeemed link never mutates an existing credential's metadata.
     */
    // GIVEN the prompt short-circuited with a minted collection link
    secretResult = {
      value: null,
      delivery: "store",
      error: "unsupported_channel",
      collectionUrl: "https://x.test/assistant/credentials/enter#token=tok",
      collectionExpiresAt: Date.now() + 30 * 60_000,
    };

    // WHEN the route handles a prompt carrying policy flags
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
          usageDescription: "Needed for billing lookups",
          allowedTools: ["make_authenticated_request"],
          injectionTemplates: [
            { hostPattern: "api.stripe.com", injectionType: "header" },
          ],
        },
      }),
    );

    // THEN it is a pending non-success carrying the link
    expect(result.ok).toBe(false);
    expect(result.pending).toBe(true);
    expect(result.cancelled).toBeUndefined();
    expect(result.collectionUrl).toBe(
      "https://x.test/assistant/credentials/enter#token=tok",
    );
    expect(result.message).toContain("NOT been stored");
    expect(result.message).toContain(
      "https://x.test/assistant/credentials/enter#token=tok",
    );

    // AND the policy travels to the prompt (for the gateway row), but no
    // metadata is upserted at mint time
    expect(
      JSON.parse(
        z.object({ policyJson: z.string() }).parse(mintParams).policyJson,
      ).injectionTemplates,
    ).toEqual([{ hostPattern: "api.stripe.com", injectionType: "header" }]);
    expect(listCredentialMetadata()[0]).toBeUndefined();

    // AND nothing was written to secure storage yet
    expect(vault).toEqual({});
  });

  test("reports a superseded prompt as a failure, not a cancel", async () => {
    /**
     * A newer message in the conversation auto-denies pending prompts. The
     * user never answered the prompt, so this must not read as a deliberate
     * cancel — the CLI keeps the error exit code and an honest message.
     */
    // GIVEN the prompt resolves with no value because it was superseded
    secretResult = { value: null, delivery: "store", reason: "superseded" };

    // WHEN the route handles the prompt
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      }),
    );

    // THEN it is a plain failure with no cancel flag
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBeUndefined();
    expect(result.error).toBe(
      "The credential prompt was superseded by a new message",
    );
  });

  test("forwards provided allowed-tools/-domains to credential metadata", async () => {
    /**
     * When the caller does supply policy flags they must reach the metadata
     * store verbatim, including an explicit empty array used to set a deny-all
     * policy.
     */
    // GIVEN a prompt request that supplies an allowed-tools list and a
    // deny-all (empty) allowed-domains list
    // WHEN the route handles it
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          conversationId: "conv-1",
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
          allowedTools: ["make_authenticated_request"],
          allowedDomains: [],
        },
      }),
    );

    // THEN the metadata upsert receives the supplied lists verbatim
    expect(result.ok).toBe(true);
    expect(listCredentialMetadata()[0]!.allowedTools).toEqual([
      "make_authenticated_request",
    ]);
    expect(listCredentialMetadata()[0]!.allowedDomains).toEqual([]);
  });

  test("redirects the ACP Claude OAuth token to the inline Connect card when the conversation can render it", async () => {
    /**
     * The acp/claude_oauth_token has a first-class in-app surface (the inline
     * Connect Claude card). When the conversation can render dynamic UI, the
     * route must NOT emit a redundant secure prompt — it returns a `redirected`
     * result telling the model to defer to the card, and never calls
     * requestSecretStandalone or writes to storage.
     */
    // GIVEN an interactive conversation that can render the Connect card AND a
    // missing-token acp_spawn failure has already raised one
    registry.register("conv-1");
    markAcpConnectCardRaised("conv-1");

    // WHEN the model prompts for the ACP Claude OAuth token
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          service: "acp",
          field: "claude_oauth_token",
          label: "Claude OAuth Token",
          conversationId: "conv-1",
        },
      }),
    );

    // THEN the prompt is redirected, not shown
    expect(result.ok).toBe(false);
    expect(result.redirected).toBe(true);
    expect(result.message).toContain("Connect Claude Code");
    // AND it must not claim "nothing to paste" — the cloud/manual card DOES ask
    // the user to paste the code/key, so that phrasing misdirects cloud users.
    expect(result.message).not.toContain("nothing to paste");

    // AND no secure prompt was issued and nothing was stored
    expect(capturedSecretParams).toBeUndefined();
    expect(vault).toEqual({});
  });

  test("still prompts when NO Connect card has been raised (proactive prompt must not dead-end)", async () => {
    /**
     * A setup flow / model fallback that prompts for acp/claude_oauth_token
     * before any missing-token acp_spawn failure has no card to point at.
     * Redirecting there would exit 0 with "click Connect" and suppress the
     * prompt, leaving auth unset — so the guard must NOT fire and the secure
     * prompt must be shown.
     */
    // GIVEN a dynamic-UI conversation where no card has been raised
    registry.register("conv-1");

    // WHEN the token is prompted for
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          service: "acp",
          field: "claude_oauth_token",
          label: "Claude OAuth Token",
          conversationId: "conv-1",
        },
      }),
    );

    // THEN it is NOT redirected — the secure prompt proceeds normally
    expect(result.redirected).toBeUndefined();
    expect(capturedSecretParams).toBeDefined();
  });

  test("still prompts for the ACP Claude token on a channel that cannot render the card", async () => {
    /**
     * On a channel/headless conversation (no dynamic UI) the inline Connect
     * card cannot appear, so the legacy secure-prompt / collection-link
     * fallback must remain available — the redirect guard must NOT fire.
     */
    // GIVEN a conversation that cannot render dynamic UI
    registry.register("conv-1", {
      channelCapabilities: resolveChannelCapabilities("telegram"),
    });
    markAcpConnectCardRaised("conv-1");

    // WHEN the model prompts for the ACP Claude OAuth token
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          service: "acp",
          field: "claude_oauth_token",
          label: "Claude OAuth Token",
          conversationId: "conv-1",
        },
      }),
    );

    // THEN the guard does not fire and the prompt proceeds normally
    expect(result.redirected).toBeUndefined();

    expect(mintParams).toMatchObject({
      service: "acp",
      field: "claude_oauth_token",
    });
  });

  test("still prompts for the ACP Claude token outside any conversation (headless CLI)", async () => {
    /**
     * A bare CLI `credentials prompt` with no conversation (headless) can't show
     * an inline card, so the guard must not fire and the prompt proceeds (where
     * `requestSecretStandalone` fails fast into the collection-link fallback).
     */
    // GIVEN no conversation resolves (headless CLI, no conversationId)

    // WHEN the ACP Claude OAuth token is prompted
    const result = credentialPromptResponseSchema.parse(
      await promptRoute!.handler({
        body: {
          service: "acp",
          field: "claude_oauth_token",
          label: "Claude OAuth Token",
        },
      }),
    );

    // THEN the guard does not fire and the prompt proceeds normally
    expect(result.redirected).toBeUndefined();
    expect(mintParams).toMatchObject({
      service: "acp",
      field: "claude_oauth_token",
    });
  });
});
