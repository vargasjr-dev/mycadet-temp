import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import {
  reseedMemorySecureKeys,
  useMemorySecureKeys,
} from "../../__tests__/helpers/secure-keys.js";
import { cesRecordBackend } from "../../security/ces-rpc-record-backend.js";
import { credentialKey } from "../../security/credential-key.js";
import {
  _resetCredentialMetadataCacheForTests,
  getCredentialMetadata,
  upsertCredentialMetadata,
} from "../../tools/credentials/metadata-store.js";
import {
  deleteVercelConfig,
  getVercelConfig,
  setVercelConfig,
} from "./config-vercel.js";

const secureKeyStore = useMemorySecureKeys();

const session = startTestCesRecordServer();
afterAll(async () => {
  _resetCredentialMetadataCacheForTests();
  await cesRecordBackend.close();
  await session.stop();
});
function metadata() {
  return getCredentialMetadata("vercel", "api_token");
}

describe("Vercel config handler", () => {
  beforeEach(() => {
    reseedMemorySecureKeys(secureKeyStore);
    session.records.clear();
    _resetCredentialMetadataCacheForTests();
  });

  // -- setVercelConfig --

  describe("setVercelConfig", () => {
    test("stores token and returns success", async () => {
      const result = await setVercelConfig("vl_test_token_123");

      expect(result.success).toBe(true);
      expect(result.hasToken).toBe(true);
      expect(secureKeyStore[credentialKey("vercel", "api_token")]).toBe(
        "vl_test_token_123",
      );
    });

    test("metadata does not include bash in allowedTools", async () => {
      await setVercelConfig("vl_test_token_123");

      expect(metadata()).toBeDefined();
      const tools = metadata()!.allowedTools;
      expect(tools).not.toContain("bash");
    });

    test("metadata does not include deploy in allowedTools", async () => {
      await setVercelConfig("vl_test_token_123");

      expect(metadata()).toBeDefined();
      const tools = metadata()!.allowedTools;
      expect(tools).not.toContain("deploy");
    });

    test("metadata explicitly clears injection templates", async () => {
      await upsertCredentialMetadata("vercel", "api_token", {
        injectionTemplates: [
          {
            hostPattern: "api.vercel.com",
            injectionType: "header",
            headerName: "Authorization",
            valuePrefix: "Bearer ",
          },
        ],
      });
      expect(metadata()?.injectionTemplates).toHaveLength(1);
      await setVercelConfig("vl_test_token_123");

      expect(metadata()).toBeDefined();
      expect(metadata()?.injectionTemplates).toBeUndefined();
    });

    test("publish_page and unpublish_page remain in allowedTools", async () => {
      await setVercelConfig("vl_test_token_123");

      expect(metadata()).toBeDefined();
      const tools = metadata()!.allowedTools;
      expect(tools).toContain("publish_page");
      expect(tools).toContain("unpublish_page");
    });

    test("allowedTools contains only publish_page and unpublish_page", async () => {
      await setVercelConfig("vl_test_token_123");

      expect(metadata()).toBeDefined();
      const tools = metadata()!.allowedTools;
      expect(tools).toEqual(["publish_page", "unpublish_page"]);
    });

    test("returns error when apiToken is not provided", async () => {
      const result = await setVercelConfig(undefined);

      expect(result.success).toBe(false);
      expect(result.hasToken).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  // -- getVercelConfig --

  describe("getVercelConfig", () => {
    test("returns hasToken true when token exists", async () => {
      secureKeyStore[credentialKey("vercel", "api_token")] = "some-token";
      const result = await getVercelConfig();

      expect(result.hasToken).toBe(true);
      expect(result.success).toBe(true);
    });

    test("returns hasToken false when no token exists", async () => {
      const result = await getVercelConfig();

      expect(result.hasToken).toBe(false);
      expect(result.success).toBe(true);
    });
  });

  // -- deleteVercelConfig --

  describe("deleteVercelConfig", () => {
    test("removes both secure key and metadata", async () => {
      secureKeyStore[credentialKey("vercel", "api_token")] = "token-to-delete";

      await upsertCredentialMetadata("vercel", "api_token");
      expect(metadata()).toBeDefined();
      const result = await deleteVercelConfig();

      expect(result.success).toBe(true);
      expect(result.hasToken).toBe(false);
      // Secure key should be removed
      expect(
        secureKeyStore[credentialKey("vercel", "api_token")],
      ).toBeUndefined();
      // Metadata should be deleted
      expect(metadata()).toBeUndefined();
    });
  });
});
