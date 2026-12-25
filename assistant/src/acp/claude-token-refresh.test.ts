import { beforeEach, describe, expect, test } from "bun:test";

import { useCredentialRecords } from "../__tests__/helpers/credential-records.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { credentialKey } from "../security/credential-key.js";
import { upsertCredentialMetadata } from "../tools/credentials/metadata-store.js";
import {
  CLAUDE_OAUTH_CONFIG,
  isAcpClaudeTokenExpiring,
  readAcpClaudeRefreshToken,
  storeAcpClaudeToken,
} from "./acp-claude-oauth.js";
import {
  ACP_OAUTH_EXPIRES_AT_FIELD,
  ACP_OAUTH_TOKEN_FIELD,
  ACP_SERVICE,
} from "./acp-credentials.js";
import { ensureFreshAcpClaudeToken } from "./claude-token-refresh.js";

useWorkspaceDatabase();
useCredentialRecords();
let keys: Record<string, string>;
const access = credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD);
const endpoint = CLAUDE_OAUTH_CONFIG.tokenExchangeUrl;
const requests = () =>
  mockHttp()
    .calls()
    .filter((c) => c.url === endpoint);
beforeEach(() => {
  keys = useMemorySecureKeys();
});
async function seed(
  expiresIn = 1,
  refreshToken: string | undefined = "refresh-me",
) {
  await storeAcpClaudeToken({
    accessToken: "sk-ant-oat-old",
    refreshToken,
    expiresIn,
  });
}
const rotated = {
  access_token: "sk-ant-oat-new",
  refresh_token: "refresh-rotated",
  expires_in: 3600,
};
describe("ensureFreshAcpClaudeToken", () => {
  test("leaves a fresh token alone", async () => {
    await seed(3600);
    await ensureFreshAcpClaudeToken();
    expect(requests()).toHaveLength(0);
    expect(keys[access]).toBe("sk-ant-oat-old");
  });
  test("does not attempt renewal without a refresh token", async () => {
    await storeAcpClaudeToken({ accessToken: "sk-ant-oat-old", expiresIn: 1 });
    await ensureFreshAcpClaudeToken();
    expect(requests()).toHaveLength(0);
  });
  test("drops leftover refresh material after an access-only replacement", async () => {
    await seed();
    keys[access] = "manual";
    await ensureFreshAcpClaudeToken();
    expect(requests()).toHaveLength(0);
    expect(await readAcpClaudeRefreshToken()).toBeNull();
    expect(
      keys[credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD)],
    ).toBeUndefined();
    expect(keys[access]).toBe("manual");
  });
  test("does not mint a new token after deletion", async () => {
    await seed();
    delete keys[access];
    await ensureFreshAcpClaudeToken();
    expect(requests()).toHaveLength(0);
    expect(keys[access]).toBeUndefined();
  });
  test("stores the rotated tokens and new expiry", async () => {
    await seed();
    mockHttp().on(endpoint, () => rotated);
    await ensureFreshAcpClaudeToken();
    expect(requests()).toHaveLength(1);
    expect(requests()[0].body).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "refresh-me",
      client_id: CLAUDE_OAUTH_CONFIG.clientId,
    });
    expect(keys[access]).toBe(rotated.access_token);
    expect(await readAcpClaudeRefreshToken()).toBe(rotated.refresh_token);
    expect(await isAcpClaudeTokenExpiring()).toBe(false);
  });
  test("a stale response cannot overwrite a newer connection", async () => {
    await seed();
    mockHttp().on(endpoint, async () => {
      await storeAcpClaudeToken({
        accessToken: "replacement",
        refreshToken: "other",
        expiresIn: 3600,
      });
      return Response.json(rotated);
    });
    await ensureFreshAcpClaudeToken();
    expect(keys[access]).toBe("replacement");
    expect(await readAcpClaudeRefreshToken()).toBe("other");
  });
  test("concurrent spawns share a refresh", async () => {
    await seed();
    mockHttp().on(endpoint, () => rotated);
    await Promise.all([
      ensureFreshAcpClaudeToken(),
      ensureFreshAcpClaudeToken(),
    ]);
    expect(requests()).toHaveLength(1);
    expect(keys[access]).toBe(rotated.access_token);
  });
  test("respects a spawn policy that denies access", async () => {
    await seed();
    await upsertCredentialMetadata(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD, {
      allowedTools: ["other_tool"],
    });
    await ensureFreshAcpClaudeToken();
    expect(requests()).toHaveLength(0);
    expect(keys[access]).toBe("sk-ant-oat-old");
  });
  test.each([
    { status: 400, body: { error: "invalid_grant" } },
    { status: 401, body: { error: "invalid_grant" } },
    { status: 200, body: { ...rotated, access_token: "" } },
  ])(
    "clears unusable renewal material without failing the spawn for %p",
    async ({ status, body }) => {
      await seed();
      mockHttp().on(endpoint, () => Response.json(body, { status }));
      await expect(ensureFreshAcpClaudeToken()).resolves.toBeUndefined();
      expect(await readAcpClaudeRefreshToken()).toBeNull();
      expect(keys[access]).toBe("sk-ant-oat-old");
    },
  );
  test("keeps renewal material after a transient failure", async () => {
    await seed();
    mockHttp().on(endpoint, () =>
      Response.json({ error: "server_error" }, { status: 503 }),
    );
    await ensureFreshAcpClaudeToken();
    expect(requests().length).toBeGreaterThan(0);
    expect(await readAcpClaudeRefreshToken()).toBe("refresh-me");
  }, 15000);
});
