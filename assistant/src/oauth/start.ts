import { isDeepStrictEqual } from "node:util";

import { sql } from "drizzle-orm";

import { getDb } from "../persistence/db-connection.js";
import { oauthProviders } from "../persistence/schema/oauth.js";
import { listProviders, type OAuthProviderRow } from "./oauth-store.js";
import { PROVIDER_SEED_DATA } from "./seed-providers.js";

type CatalogEntry = (typeof PROVIDER_SEED_DATA)[string];
type ProviderProfile = Pick<
  CatalogEntry,
  "provider" | "authorizeUrl" | "tokenExchangeUrl" | "defaultScopes"
> &
  Partial<CatalogEntry>;

/** Sync changed catalog fields while preserving user-defined base URLs. */
export function startOAuthProviders(
  profiles: ProviderProfile[] = Object.values(PROVIDER_SEED_DATA),
): void {
  const db = getDb();
  const now = Date.now();
  const stored = new Map(listProviders().map((row) => [row.provider, row]));
  for (const p of profiles) {
    const fields = {
      authorizeUrl: p.authorizeUrl,
      tokenExchangeUrl: p.tokenExchangeUrl,
      refreshUrl: p.refreshUrl ?? null,
      // Coerce undefined and empty string to the default. The schema declares
      // this column as NOT NULL with default "client_secret_post"; passing null
      // here would be a type error, and an empty string is never a valid OAuth
      // token endpoint auth method.
      tokenEndpointAuthMethod:
        p.tokenEndpointAuthMethod || "client_secret_post",
      tokenExchangeBodyFormat: p.tokenExchangeBodyFormat || "form",
      userinfoUrl: p.userinfoUrl ?? null,
      pingUrl: p.pingUrl ?? null,
      pingMethod: p.pingMethod ?? null,
      pingHeaders: p.pingHeaders ? JSON.stringify(p.pingHeaders) : null,
      pingBody: p.pingBody !== undefined ? JSON.stringify(p.pingBody) : null,
      revokeUrl: p.revokeUrl ?? null,
      revokeBodyTemplate: p.revokeBodyTemplate
        ? JSON.stringify(p.revokeBodyTemplate)
        : null,
      baseUrl: p.baseUrl ?? null,
      defaultScopes: JSON.stringify(p.defaultScopes),
      availableScopes: p.availableScopes
        ? JSON.stringify(p.availableScopes)
        : null,
      // Coerce empty string to the default space separator. An empty separator
      // would join scopes into a single concatenated token (e.g. "readwrite"),
      // which is never a valid OAuth authorize URL value.
      scopeSeparator: p.scopeSeparator || " ",
      authorizeParams: p.authorizeParams
        ? JSON.stringify(p.authorizeParams)
        : null,
      displayLabel: p.displayLabel ?? null,
      description: p.description ?? null,
      dashboardUrl: p.dashboardUrl ?? null,
      clientIdPlaceholder: p.clientIdPlaceholder ?? null,
      logoUrl: p.logoUrl ?? null,
      requiresClientSecret: p.requiresClientSecret !== false ? 1 : 0,
      loopbackPort: p.loopbackPort ?? null,
      injectionTemplates: p.injectionTemplates
        ? JSON.stringify(p.injectionTemplates)
        : null,
      appType: p.appType ?? null,
      setupNotes: p.setupNotes ? JSON.stringify(p.setupNotes) : null,
      identityUrl: p.identityUrl ?? null,
      identityMethod: p.identityMethod ?? null,
      identityHeaders: p.identityHeaders
        ? JSON.stringify(p.identityHeaders)
        : null,
      identityBody:
        p.identityBody !== undefined ? JSON.stringify(p.identityBody) : null,
      identityResponsePaths: p.identityResponsePaths
        ? JSON.stringify(p.identityResponsePaths)
        : null,
      identityFormat: p.identityFormat ?? null,
      identityOkField: p.identityOkField ?? null,
      responseOkField: p.responseOkField ?? null,
    };
    const current = stored.get(p.provider);
    const next: OAuthProviderRow = {
      provider: p.provider,
      ...fields,
      baseUrl: current?.baseUrl ?? fields.baseUrl,
      createdAt: current?.createdAt ?? now,
      updatedAt: current?.updatedAt ?? now,
    };
    if (isDeepStrictEqual(current, next)) {
      continue;
    }

    db.insert(oauthProviders)
      .values({
        provider: p.provider,
        ...fields,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: oauthProviders.provider,
        set: {
          ...fields,
          baseUrl: sql`COALESCE(${oauthProviders.baseUrl}, ${fields.baseUrl})`,
          updatedAt: now,
        },
      })
      .run();
    stored.set(p.provider, { ...next, updatedAt: now });
  }
}
