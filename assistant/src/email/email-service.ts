/**
 * Email services: the assistant sends and receives email through either the
 * cloud-managed inbox ("cadet") or a user-provided provider account
 * ("resend", "mailgun"). Provider configuration is the provider's stored
 * `api_key` credential; inbound arrives through the gateway's per-provider
 * webhook routes (`gateway/src/http/routes/resend-webhook.ts`,
 * `mailgun-webhook.ts`).
 *
 * The service ids here are the credential-store service names those webhook
 * routes and the web client's provider setup read (`EMAIL_BYO_PROVIDERS` in
 * `clients/web/src/lib/provider-catalogs.ts` mirrors this list, where it
 * predates the "cadet" naming). Adding a provider means a new gateway
 * webhook route and a web catalog entry, so extend all three together.
 */

import { credentialKey } from "../security/credential-key.js";
import { getSecureKeyAsync } from "../security/secure-keys.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("email-service");

/**
 * Every email service the assistant can be configured with. "cadet" is the
 * cloud-managed inbox; the credential-backed services ride the user's own
 * provider account.
 */
export type EmailService = "cadet" | "resend" | "mailgun";

const EMAIL_CREDENTIAL_SERVICES = ["resend", "mailgun"] as const;

export type EmailCredentialService = (typeof EMAIL_CREDENTIAL_SERVICES)[number];

function isEmailCredentialService(
  service: string,
): service is EmailCredentialService {
  return EMAIL_CREDENTIAL_SERVICES.some((s) => s === service);
}

/**
 * The first credential-backed email provider whose API key is stored, or
 * `undefined` when none is configured. Credential presence is the
 * configuration claim, the same standard the other channels' readiness
 * checks apply to their tokens. A registered Cadet inbox takes precedence
 * over these — callers consult the registered-inbox state first and treat
 * "cadet" as the cloud path.
 */
export async function resolveConfiguredEmailService(): Promise<
  EmailCredentialService | undefined
> {
  for (const service of EMAIL_CREDENTIAL_SERVICES) {
    if (await getSecureKeyAsync(credentialKey(service, "api_key"))) {
      return service;
    }
  }
  return undefined;
}

/**
 * A stored or deleted credential-backed provider key changes the email channel's
 * readiness verdict, and that check lives in the readiness service's
 * TTL-cached remote bucket; drop the cached snapshot so the next readiness
 * read re-evaluates instead of serving the pre-write answer for the rest of
 * the TTL. Called from the credential write and delete paths. Best-effort:
 * the credential change already succeeded, and a missed invalidation
 * self-heals when the TTL lapses.
 */
export async function invalidateEmailReadinessForCredentialChange(
  service: string,
): Promise<void> {
  if (!isEmailCredentialService(service)) {
    return;
  }
  try {
    // Lazily imported: the readiness service sits in the daemon handler
    // graph, which credential writers (CLI, plugin API) should not load
    // unless a credential-backed provider key actually changed.
    const { getReadinessService } =
      await import("../daemon/handlers/config-channels.js");
    getReadinessService().invalidateChannel("email");
  } catch (err) {
    log.warn(
      { err, service },
      "Credential change succeeded, but email readiness invalidation failed",
    );
  }
}
