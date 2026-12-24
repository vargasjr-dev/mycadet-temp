import { resolveAccessTokenKey } from "../../oauth/credential-token-resolver.js";
import { createConnection, upsertApp } from "../../oauth/oauth-store.js";
import { setSecureKeyAsync } from "../../security/secure-keys.js";
export async function seedSlackOAuth(account: string, token: string) {
  const app = await upsertApp("slack", "slack-test");
  const row = createConnection({
    oauthAppId: app.id,
    provider: "slack",
    accountInfo: account,
    grantedScopes: [],
    hasRefreshToken: false,
  });
  await setSecureKeyAsync(resolveAccessTokenKey("slack", row.id), token);
  return row.id;
}
