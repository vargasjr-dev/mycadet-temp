import type { OAuthConnection } from "../oauth/connection.js";
import { resolveOAuthConnection } from "../oauth/connection-resolver.js";
import { BadRequestError } from "../runtime/routes/errors.js";
import type { MessagingProvider } from "./provider.js";
import { getConnectedProviders, getMessagingProvider } from "./registry.js";

/** Resolve the provider: named outright, or auto-selected when only one is connected. */
export async function resolveProvider(
  platformInput?: string,
): Promise<MessagingProvider> {
  if (platformInput) {
    return getMessagingProvider(platformInput);
  }
  const connected = await getConnectedProviders();
  if (connected.length === 1) {
    return connected[0];
  }
  if (connected.length === 0) {
    throw new BadRequestError(
      "No messaging platforms are connected. Check connection status, then set up a platform.",
    );
  }
  const names = connected.map((p) => `"${p.id}"`).join(", ");
  throw new BadRequestError(
    `Multiple platforms connected (${names}). Specify the platform.`,
  );
}

/**
 * Resolve an OAuthConnection for the provider. Undefined for providers that
 * manage credentials internally (Telegram bot tokens, Slack bot tokens).
 */
export async function getProviderConnection(
  provider: MessagingProvider,
  account?: string,
): Promise<OAuthConnection | undefined> {
  if (provider.resolveConnection) {
    return provider.resolveConnection(account);
  }
  if (await provider.isConnected?.()) {
    return undefined;
  }
  return resolveOAuthConnection(provider.credentialService, {
    account,
    requiredScopes: provider.requiredScopes,
  });
}
