/**
 * Tests for the set-path metadata invariant: catalog-eligible secrets must
 * leave a metadata entry behind; runtime-managed oauth accounts settle
 * without one (the catalog never lists them).
 *
 * Regression context: the token manager persists refreshed Google tokens
 * under `oauth_connection/<id>/...`; before the internal-account exemption
 * those writes landed in keys.enc but reported ok:false, so every hourly
 * refresh raised TokenExpiredError with the fresh token already stored.
 */

import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CesRpcMethod } from "@mycadet/service-contracts/credential-rpc";
import type { SecureKeyBackend } from "@mycadet/credential-storage";

import { buildCrudHandlers } from "./main.js";
import {
  getMetadataStore,
  resetMetadataStoreForTests,
} from "./records/metadata-store.js";

function fakeBackend(over: Partial<SecureKeyBackend> = {}): SecureKeyBackend {
  return {
    get: async () => undefined,
    set: async () => true,
    delete: async () => "deleted",
    list: async () => [],
    ...over,
  };
}

function withFreshCesDataRoot(): void {
  process.env.CES_DATA_DIR = join(
    tmpdir(),
    `ces-invariant-${randomBytes(4).toString("hex")}`,
  );
  resetMetadataStoreForTests();
}

const ctx = { sessionId: "test-session" };
const audit = { info: () => {} };

describe("the set-path metadata invariant", () => {
  test("a refreshed oauth access token settles without a metadata entry", async () => {
    withFreshCesDataRoot();
    const handlers = buildCrudHandlers(fakeBackend(), audit);
    const res = await handlers[CesRpcMethod.SetCredential]!(
      {
        account: "oauth_connection/conn-42/access_token",
        value: "fresh-access-token",
      },
      ctx,
    );
    expect(res).toEqual({ ok: true });
    expect(getMetadataStore().list()).toEqual([]);
  });

  test("an oauth app client secret settles the same way", async () => {
    withFreshCesDataRoot();
    const handlers = buildCrudHandlers(fakeBackend(), audit);
    const res = await handlers[CesRpcMethod.SetCredential]!(
      {
        account: "oauth_app/gcal/client_secret",
        value: "client-secret",
      },
      ctx,
    );
    expect(res).toEqual({ ok: true });
    expect(getMetadataStore().list()).toEqual([]);
  });

  test("a catalog credential still mints its metadata entry", async () => {
    withFreshCesDataRoot();
    const handlers = buildCrudHandlers(fakeBackend(), audit);
    const res = await handlers[CesRpcMethod.SetCredential]!(
      {
        account: "credential/cadet/assistant_api_key",
        value: "sk-123",
      },
      ctx,
    );
    expect(res).toEqual({ ok: true });
    expect(
      getMetadataStore().getByAccount("credential/cadet/assistant_api_key"),
    ).toBeDefined();
  });

  test("an unprefixed non-internal name still fails the invariant", async () => {
    withFreshCesDataRoot();
    const handlers = buildCrudHandlers(fakeBackend(), audit);
    const res = await handlers[CesRpcMethod.SetCredential]!(
      {
        account: "foo/bar",
        value: "x",
      },
      ctx,
    );
    expect(res).toEqual({ ok: false });
  });

  test("bulk set settles per account: internal ok, catalog minted, garbage fails", async () => {
    withFreshCesDataRoot();
    const handlers = buildCrudHandlers(fakeBackend(), audit);
    const res = await handlers[CesRpcMethod.BulkSetCredentials]!(
      {
        credentials: [
          { account: "oauth_connection/conn-42/refresh_token", value: "r" },
          { account: "credential/cadet/assistant_api_key", value: "sk-123" },
          { account: "nope/none", value: "x" },
        ],
      },
      ctx,
    );
    expect(res).toEqual({
      results: [
        { account: "oauth_connection/conn-42/refresh_token", ok: true },
        { account: "credential/cadet/assistant_api_key", ok: true },
        { account: "nope/none", ok: false },
      ],
    });
  });
});
