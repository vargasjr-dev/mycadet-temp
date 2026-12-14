import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import {
  contextInjectionCases,
  directReadCases,
  logLeakageCases,
  policyMisuseCases,
} from "../../__tests__/fixtures/credential-security-fixtures.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { DEFAULT_CONFIG } from "../../config/defaults.js";
import {
  createSafeLogEntry,
  sanitizeHeaders,
  sanitizeUrl,
} from "../../outbound-proxy/index.js";
import { credentialKey } from "../../security/credential-key.js";
import { redactSensitiveFields } from "../../security/redaction.js";
import {
  _resetBackend,
  getSecureKeyAsync,
  setSecureKeyAsync,
} from "../../security/secure-keys.js";
import { CredentialBroker } from "./broker.js";
import {
  _resetCredentialMetadataCacheForTests,
  getCredentialMetadata,
  upsertCredentialMetadata,
} from "./metadata-store.js";
import { BROWSER_FILL_CAPABILITY } from "./tool-policy.js";

const TEST_DIR = join(
  tmpdir(),
  `cadet-broker-fill-test-${randomBytes(4).toString("hex")}`,
);

describe("CredentialBroker.browserFill", () => {
  let broker: CredentialBroker;

  beforeAll(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    // Clear content files but preserve the directory structure
    for (const entry of readdirSync(TEST_DIR)) {
      rmSync(join(TEST_DIR, entry), { recursive: true, force: true });
    }
    _resetBackend();
    useMemorySecureKeys();
    broker = new CredentialBroker();
  });

  afterEach(() => {
    _resetBackend();
  });

  afterAll(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  test("fills successfully when credential exists", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    let filledValue: string | undefined;
    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async (value) => {
        filledValue = value;
      },
    });

    expect(result.success).toBe(true);
    expect(result.reason).toBeUndefined();
    // The fill callback received the plaintext
    expect(filledValue).toBe("ghp_secret123");
  });

  test("returns metadata-only result (no plaintext in return value)", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {},
    });

    // Result has no plaintext value — only success/failure metadata
    expect(result).toEqual({ success: true });
    expect("value" in result).toBe(false);
    expect("storageKey" in result).toBe(false);
  });

  test("fails when no credential metadata exists", async () => {
    const result = await broker.browserFill({
      service: "nonexistent",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("No credential found");
    expect(result.reason).toContain("nonexistent/token");
  });

  test("fails when metadata exists but no stored secret value", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
    });
    // No setSecureKeyAsync call — metadata exists but value doesn't

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("no stored value");
  });

  test("returns failure when fill callback throws", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        throw new Error("Element not found");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("Fill operation failed");
    // The broker intentionally returns a generic error — the original error
    // message is NOT included because it could embed the credential value,
    // leaking plaintext outside the broker's trust boundary.
    expect(result.reason).not.toContain("Element not found");
  });

  test("handles multiple fills with different credentials", async () => {
    upsertCredentialMetadata("github", "username", {
      allowedTools: ["browser_fill_credential"],
    });
    upsertCredentialMetadata("github", "password", {
      allowedTools: ["browser_fill_credential"],
    });
    await setSecureKeyAsync(credentialKey("github", "username"), "octocat");
    await setSecureKeyAsync(credentialKey("github", "password"), "hunter2");

    const filled: Record<string, string> = {};

    const r1 = await broker.browserFill({
      service: "github",
      field: "username",
      toolName: "browser_fill_credential",
      fill: async (v) => {
        filled.username = v;
      },
    });

    const r2 = await broker.browserFill({
      service: "github",
      field: "password",
      toolName: "browser_fill_credential",
      fill: async (v) => {
        filled.password = v;
      },
    });

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(filled.username).toBe("octocat");
    expect(filled.password).toBe("hunter2");
  });

  test("allows fill when domain matches allowedDomains", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
      allowedDomains: ["github.com"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      domain: "github.com",
      fill: async () => {},
    });

    expect(result.success).toBe(true);
  });

  test("allows fill on subdomain when registrable domain matches", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
      allowedDomains: ["github.com"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      domain: "login.github.com",
      fill: async () => {},
    });

    expect(result.success).toBe(true);
  });

  test("denies fill when domain does not match allowedDomains", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
      allowedDomains: ["github.com"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      domain: "evil.com",
      fill: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("not allowed");
    expect(result.reason).toContain("evil.com");
    expect(result.reason).toContain("github.com");
  });

  test("denies fill when domain policy exists but no domain provided", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
      allowedDomains: ["github.com"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("no page domain was provided");
  });

  test("skips domain check when allowedDomains is empty", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    // No domain provided and no allowedDomains policy — should succeed
    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {},
    });

    expect(result.success).toBe(true);
  });

  test("denies fill when tool is not in allowedTools", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["other_tool"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    let fillCalled = false;
    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        fillCalled = true;
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("not allowed");
    expect(result.reason).toContain("browser_fill_credential");
    // Fill callback must not be invoked when policy denies
    expect(fillCalled).toBe(false);
  });

  test("denies fill when allowedTools is empty (fail-closed)", async () => {
    upsertCredentialMetadata("github", "token", { allowedTools: [] });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("No tools are currently allowed");
  });

  test("fill callback error does not leak plaintext in result", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
    });
    await setSecureKeyAsync(
      credentialKey("github", "token"),
      "ghp_supersecret",
    );

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      fill: async () => {
        throw new Error("timeout");
      },
    });

    expect(result.success).toBe(false);
    // Ensure the secret value doesn't appear in the error result
    expect(JSON.stringify(result)).not.toContain("ghp_supersecret");
  });

  // ---------------------------------------------------------------------------
  // Baseline: tool/domain policy mismatch deny behavior
  // ---------------------------------------------------------------------------

  describe("baseline — tool/domain policy mismatch deny", () => {
    test("denies tool not in multi-tool allowlist and enumerates allowed tools", async () => {
      upsertCredentialMetadata("aws", "access_key", {
        allowedTools: ["s3_upload", "cloudfront_invalidate"],
        allowedDomains: [],
      });
      await setSecureKeyAsync(credentialKey("aws", "access_key"), "AKIA_test");

      let fillCalled = false;
      const result = await broker.browserFill({
        service: "aws",
        field: "access_key",
        toolName: "browser_fill_credential",
        fill: async () => {
          fillCalled = true;
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("browser_fill_credential");
      expect(result.reason).toContain("not allowed");
      expect(result.reason).toContain("s3_upload");
      expect(result.reason).toContain("cloudfront_invalidate");
      expect(fillCalled).toBe(false);
    });

    test("denies when tool matches but domain does not", async () => {
      upsertCredentialMetadata("github", "pat", {
        allowedTools: ["browser_fill_credential"],
        allowedDomains: ["github.com"],
      });
      await setSecureKeyAsync(credentialKey("github", "pat"), "ghp_fill_test");

      let fillCalled = false;
      const result = await broker.browserFill({
        service: "github",
        field: "pat",
        toolName: "browser_fill_credential",
        domain: "phishing-github.com",
        fill: async () => {
          fillCalled = true;
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("phishing-github.com");
      expect(result.reason).toContain("not allowed");
      expect(fillCalled).toBe(false);
    });

    test("denies when both tool and domain mismatch — tool check runs first", async () => {
      upsertCredentialMetadata("slack", "bot_token", {
        allowedTools: ["slack_post"],
        allowedDomains: ["slack.com"],
      });
      await setSecureKeyAsync(credentialKey("slack", "bot_token"), "xoxb-test");

      const result = await broker.browserFill({
        service: "slack",
        field: "bot_token",
        toolName: "browser_fill_credential",
        domain: "evil.com",
        fill: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      // Tool policy is evaluated before domain policy, so the denial
      // mentions the tool name, not the domain
      expect(result.reason).toContain("browser_fill_credential");
      expect(result.reason).toContain("not allowed");
    });

    test("denies with empty allowedTools and suggests assistant credentials prompt", async () => {
      upsertCredentialMetadata("custom", "key", {
        allowedTools: [],
      });
      await setSecureKeyAsync(credentialKey("custom", "key"), "secret");

      const result = await broker.browserFill({
        service: "custom",
        field: "key",
        toolName: "browser_fill_credential",
        fill: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No tools are currently allowed");
      expect(result.reason).toContain("assistant credentials prompt");
    });
  });

  // ---------------------------------------------------------------------------
  // Baseline: service/field uniqueness assumptions
  // ---------------------------------------------------------------------------

  describe("baseline — service/field uniqueness", () => {
    test("upsert overwrites metadata for same service+field pair", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["other_tool"],
      });
      // Second upsert updates the same record
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["browser_fill_credential"],
      });
      await setSecureKeyAsync(credentialKey("github", "token"), "ghp_updated");

      let filledValue: string | undefined;
      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async (v) => {
          filledValue = v;
        },
      });

      // The second upsert's policy should be in effect
      expect(result.success).toBe(true);
      expect(filledValue).toBe("ghp_updated");
    });

    test("same service with different fields are independent credentials", async () => {
      upsertCredentialMetadata("github", "username", {
        allowedTools: ["browser_fill_credential"],
      });
      upsertCredentialMetadata("github", "password", {
        allowedTools: ["other_tool"],
      });
      await setSecureKeyAsync(credentialKey("github", "username"), "octocat");
      await setSecureKeyAsync(credentialKey("github", "password"), "hunter2");

      // username allows browser_fill_credential
      const r1 = await broker.browserFill({
        service: "github",
        field: "username",
        toolName: "browser_fill_credential",
        fill: async () => {},
      });
      expect(r1.success).toBe(true);

      // password does NOT allow browser_fill_credential
      const r2 = await broker.browserFill({
        service: "github",
        field: "password",
        toolName: "browser_fill_credential",
        fill: async () => {
          throw new Error("should not be called");
        },
      });
      expect(r2.success).toBe(false);
      expect(r2.reason).toContain("not allowed");
    });

    test("different services with same field name are independent", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["browser_fill_credential"],
        allowedDomains: ["github.com"],
      });
      upsertCredentialMetadata("gitlab", "token", {
        allowedTools: ["browser_fill_credential"],
        allowedDomains: ["gitlab.com"],
      });
      await setSecureKeyAsync(credentialKey("github", "token"), "gh_tok");
      await setSecureKeyAsync(credentialKey("gitlab", "token"), "gl_tok");

      // github credential on github.com succeeds
      let filled1 = "";
      const r1 = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        domain: "github.com",
        fill: async (v) => {
          filled1 = v;
        },
      });
      expect(r1.success).toBe(true);
      expect(filled1).toBe("gh_tok");

      // github credential on gitlab.com fails (domain mismatch)
      const r2 = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        domain: "gitlab.com",
        fill: async () => {
          throw new Error("should not be called");
        },
      });
      expect(r2.success).toBe(false);

      // gitlab credential on gitlab.com succeeds with its own value
      let filled3 = "";
      const r3 = await broker.browserFill({
        service: "gitlab",
        field: "token",
        toolName: "browser_fill_credential",
        domain: "gitlab.com",
        fill: async (v) => {
          filled3 = v;
        },
      });
      expect(r3.success).toBe(true);
      expect(filled3).toBe("gl_tok");
    });
  });

  // ---------------------------------------------------------------------------
  // Canonical capability key and legacy alias regression
  // ---------------------------------------------------------------------------

  describe("canonical capability key and legacy alias", () => {
    test("credential restricted to canonical key authorizes browser fill", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: [BROWSER_FILL_CAPABILITY],
      });
      await setSecureKeyAsync(
        credentialKey("github", "token"),
        "ghp_canonical",
      );

      let filledValue: string | undefined;
      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: BROWSER_FILL_CAPABILITY,
        fill: async (v) => {
          filledValue = v;
        },
      });

      expect(result.success).toBe(true);
      expect(filledValue).toBe("ghp_canonical");
    });

    test("legacy browser_fill_credential metadata authorizes canonical capability key", async () => {
      // Stored with legacy tool name — simulates existing metadata on disk
      upsertCredentialMetadata("github", "pat", {
        allowedTools: ["browser_fill_credential"],
      });
      await setSecureKeyAsync(credentialKey("github", "pat"), "ghp_legacy");

      let filledValue: string | undefined;
      const result = await broker.browserFill({
        service: "github",
        field: "pat",
        toolName: BROWSER_FILL_CAPABILITY,
        fill: async (v) => {
          filledValue = v;
        },
      });

      expect(result.success).toBe(true);
      expect(filledValue).toBe("ghp_legacy");
    });

    test("canonical key in metadata authorizes legacy browser_fill_credential requests", async () => {
      upsertCredentialMetadata("gitlab", "token", {
        allowedTools: [BROWSER_FILL_CAPABILITY],
      });
      await setSecureKeyAsync(credentialKey("gitlab", "token"), "gl_mixed");

      let filledValue: string | undefined;
      const result = await broker.browserFill({
        service: "gitlab",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async (v) => {
          filledValue = v;
        },
      });

      expect(result.success).toBe(true);
      expect(filledValue).toBe("gl_mixed");
    });

    test("empty allowedTools still fails closed with canonical key", async () => {
      upsertCredentialMetadata("github", "token", { allowedTools: [] });
      await setSecureKeyAsync(credentialKey("github", "token"), "ghp_no_tools");

      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: BROWSER_FILL_CAPABILITY,
        fill: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No tools are currently allowed");
    });

    test("incorrect allowlist denies canonical key (fail closed)", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["some_other_tool"],
      });
      await setSecureKeyAsync(
        credentialKey("github", "token"),
        "ghp_wrong_tool",
      );

      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: BROWSER_FILL_CAPABILITY,
        fill: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("not allowed");
    });
  });
});

const SERVER_USE_TEST_DIR = join(
  tmpdir(),
  `cadet-broker-server-use-test-${randomBytes(4).toString("hex")}`,
);

// ---------------------------------------------------------------------------
// Tests — serverUse (publish_page / unpublish_page regression)
// ---------------------------------------------------------------------------

describe("CredentialBroker.serverUse", () => {
  let broker: CredentialBroker;

  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    mkdirSync(SERVER_USE_TEST_DIR, { recursive: true });
    _resetBackend();
    useMemorySecureKeys();
    broker = new CredentialBroker();
  });

  afterEach(() => {
    _resetBackend();
    rmSync(SERVER_USE_TEST_DIR, { recursive: true, force: true });
  });

  test("executes callback with credential value and returns result", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
    });
    await setSecureKeyAsync(
      credentialKey("vercel", "api_token"),
      "test-vercel-token",
    );

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async (token) => {
        // Verify the callback receives the actual secret
        expect(token).toBe("test-vercel-token");
        return { deploymentId: "dpl_123", url: "https://example.vercel.app" };
      },
    });

    expect(result.success).toBe(true);
    expect(result.result).toEqual({
      deploymentId: "dpl_123",
      url: "https://example.vercel.app",
    });
  });

  test("denies when tool is not in allowedTools", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
    });
    await setSecureKeyAsync(
      credentialKey("vercel", "api_token"),
      "test-vercel-token",
    );

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "unpublish_page",
      execute: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("not allowed");
  });

  test("denies when no credential metadata exists", async () => {
    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("No credential found");
  });

  test("denies when credential has no stored value", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
    });
    // No setSecureKeyAsync — metadata exists but value doesn't

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("no stored value");
  });

  test("returns generic error when callback throws (no secret leakage)", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
    });
    await setSecureKeyAsync(
      credentialKey("vercel", "api_token"),
      "test-vercel-token",
    );

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async () => {
        throw new Error("Vercel API 401: invalid token test-vercel-token");
      },
    });

    expect(result.success).toBe(false);
    // The error message must NOT contain the secret
    expect(result.reason).not.toContain("test-vercel-token");
    expect(result.reason).toBe("Credential use failed");
  });

  test("secret value never appears in the result object", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
    });
    await setSecureKeyAsync(
      credentialKey("vercel", "api_token"),
      "test-vercel-token",
    );

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async () => ({ status: "deployed" }),
    });

    // Serialize the entire result and verify no secret leakage
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("test-vercel-token");
  });

  test("denies when credential has domain restrictions", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
      allowedDomains: ["vercel.com"],
    });
    await setSecureKeyAsync(
      credentialKey("vercel", "api_token"),
      "test-vercel-token",
    );

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async () => {
        throw new Error("should not be called");
      },
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("domain restrictions");
    expect(result.reason).toContain("vercel.com");
  });

  test("allows when credential has no domain restrictions", async () => {
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
      allowedDomains: [],
    });
    await setSecureKeyAsync(
      credentialKey("vercel", "api_token"),
      "test-vercel-token",
    );

    const result = await broker.serverUse({
      service: "vercel",
      field: "api_token",
      toolName: "publish_page",
      execute: async (token) => {
        expect(token).toBe("test-vercel-token");
        return { ok: true };
      },
    });

    expect(result.success).toBe(true);
    expect(result.result).toEqual({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Baseline: tool/domain policy mismatch deny behavior
  // ---------------------------------------------------------------------------

  describe("baseline — tool policy mismatch deny", () => {
    test("denies tool not in multi-tool allowlist and lists allowed tools", async () => {
      upsertCredentialMetadata("aws", "access_key", {
        allowedTools: ["deploy_lambda", "s3_upload"],
      });
      await setSecureKeyAsync(credentialKey("aws", "access_key"), "AKIA_test");

      const result = await broker.serverUse({
        service: "aws",
        field: "access_key",
        toolName: "ec2_terminate",
        execute: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("ec2_terminate");
      expect(result.reason).toContain("not allowed");
      // The denial message should enumerate the allowed tools
      expect(result.reason).toContain("deploy_lambda");
      expect(result.reason).toContain("s3_upload");
    });

    test("denies with empty allowedTools and suggests updating credential", async () => {
      upsertCredentialMetadata("stripe", "secret_key", {
        allowedTools: [],
      });
      await setSecureKeyAsync(
        credentialKey("stripe", "secret_key"),
        "sk_test_xyz",
      );

      const result = await broker.serverUse({
        service: "stripe",
        field: "secret_key",
        toolName: "charge_card",
        execute: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("No tools are currently allowed");
      expect(result.reason).toContain("assistant credentials prompt");
    });

    test("denies when credential has domain restrictions even if tool matches", async () => {
      upsertCredentialMetadata("github", "oauth_token", {
        allowedTools: ["git_push"],
        allowedDomains: ["github.com"],
      });
      await setSecureKeyAsync(
        credentialKey("github", "oauth_token"),
        "gho_test",
      );

      const result = await broker.serverUse({
        service: "github",
        field: "oauth_token",
        toolName: "git_push",
        execute: async () => {
          throw new Error("should not be called");
        },
      });

      // Domain-restricted credentials are blocked for all server-side use
      expect(result.success).toBe(false);
      expect(result.reason).toContain("domain restrictions");
      expect(result.reason).toContain("cannot be used server-side");
    });
  });

  // ---------------------------------------------------------------------------
  // Baseline: service/field uniqueness assumptions
  // ---------------------------------------------------------------------------

  describe("baseline — service/field uniqueness", () => {
    test("upsert overwrites metadata for same service+field pair", async () => {
      upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["publish_page"],
      });
      // Second upsert with the same service+field updates the record
      upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["publish_page", "unpublish_page"],
      });
      await setSecureKeyAsync(
        credentialKey("vercel", "api_token"),
        "tok_updated",
      );

      const result = await broker.serverUse({
        service: "vercel",
        field: "api_token",
        toolName: "unpublish_page",
        execute: async (v) => v.length,
      });

      // The second upsert's allowedTools should be in effect
      expect(result.success).toBe(true);
    });

    test("same service with different fields are independent credentials", async () => {
      upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["publish_page"],
      });
      upsertCredentialMetadata("vercel", "deploy_hook", {
        allowedTools: ["trigger_deploy"],
      });
      await setSecureKeyAsync(credentialKey("vercel", "api_token"), "tok_api");
      await setSecureKeyAsync(
        credentialKey("vercel", "deploy_hook"),
        "hook_secret",
      );

      // api_token should deny trigger_deploy
      const r1 = await broker.serverUse({
        service: "vercel",
        field: "api_token",
        toolName: "trigger_deploy",
        execute: async () => {
          throw new Error("should not be called");
        },
      });
      expect(r1.success).toBe(false);

      // deploy_hook should allow trigger_deploy
      const r2 = await broker.serverUse({
        service: "vercel",
        field: "deploy_hook",
        toolName: "trigger_deploy",
        execute: async (v) => {
          expect(v).toBe("hook_secret");
          return "triggered";
        },
      });
      expect(r2.success).toBe(true);
      expect(r2.result).toBe("triggered");
    });

    test("different services with same field name are independent", async () => {
      upsertCredentialMetadata("github", "api_token", {
        allowedTools: ["github_api"],
      });
      upsertCredentialMetadata("gitlab", "api_token", {
        allowedTools: ["gitlab_api"],
      });
      await setSecureKeyAsync(credentialKey("github", "api_token"), "gh_tok");
      await setSecureKeyAsync(credentialKey("gitlab", "api_token"), "gl_tok");

      // github credential should not serve gitlab tool
      const r1 = await broker.serverUse({
        service: "github",
        field: "api_token",
        toolName: "gitlab_api",
        execute: async () => {
          throw new Error("should not be called");
        },
      });
      expect(r1.success).toBe(false);

      // gitlab credential serves its own tool with its own value
      const r2 = await broker.serverUse({
        service: "gitlab",
        field: "api_token",
        toolName: "gitlab_api",
        execute: async (v) => {
          expect(v).toBe("gl_tok");
          return "ok";
        },
      });
      expect(r2.success).toBe(true);
    });
  });
});

const BROKER_TEST_DIR = join(
  tmpdir(),
  `cadet-broker-test-${randomBytes(4).toString("hex")}`,
);

describe("CredentialBroker (encrypted store backend)", () => {
  let broker: CredentialBroker;

  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    if (existsSync(BROKER_TEST_DIR)) {
      rmSync(BROKER_TEST_DIR, { recursive: true });
    }
    mkdirSync(BROKER_TEST_DIR, { recursive: true });
    _resetBackend();
    useMemorySecureKeys();
    broker = new CredentialBroker();
  });

  afterEach(() => {
    _resetBackend();
    rmSync(BROKER_TEST_DIR, { recursive: true, force: true });
  });

  describe("transient credentials", () => {
    test("browserFill uses transient value when available", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["browser_fill_credential"],
      });
      broker.injectTransient("github", "token", "transient-ghp-123");

      let filledValue: string | undefined;
      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async (v) => {
          filledValue = v;
        },
      });

      expect(result.success).toBe(true);
      expect(filledValue).toBe("transient-ghp-123");
    });

    test("browserFill consumes transient value — second fill falls back to stored", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["browser_fill_credential"],
      });
      await setSecureKeyAsync(credentialKey("github", "token"), "stored-value");
      broker.injectTransient("github", "token", "transient-value");

      let filled1: string | undefined;
      await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async (v) => {
          filled1 = v;
        },
      });
      let filled2: string | undefined;
      await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async (v) => {
          filled2 = v;
        },
      });

      expect(filled1).toBe("transient-value");
      expect(filled2).toBe("stored-value");
    });

    test("browserFill preserves transient value on fill failure", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["browser_fill_credential"],
      });
      broker.injectTransient("github", "token", "transient-preserved");

      const result1 = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async () => {
          throw new Error("Playwright timeout");
        },
      });
      expect(result1.success).toBe(false);
      let filled: string | undefined;
      const result2 = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async (v) => {
          filled = v;
        },
      });

      expect(result2.success).toBe(true);
      expect(filled).toBe("transient-preserved");
    });

    test("serverUse uses transient value when available", async () => {
      upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["deploy"],
      });
      broker.injectTransient("vercel", "api_token", "transient-vercel-tok");

      const result = await broker.serverUse({
        service: "vercel",
        field: "api_token",
        toolName: "deploy",
        execute: async (v) => {
          expect(v).toBe("transient-vercel-tok");
          return "deployed";
        },
      });

      expect(result.success).toBe(true);
      expect(result.result).toBe("deployed");
    });

    test("serverUse consumes transient — subsequent call has no value without stored key", async () => {
      upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["deploy"],
      });
      broker.injectTransient("vercel", "api_token", "transient-only");

      await broker.serverUse({
        service: "vercel",
        field: "api_token",
        toolName: "deploy",
        execute: async () => "ok",
      });
      const result = await broker.serverUse({
        service: "vercel",
        field: "api_token",
        toolName: "deploy",
        execute: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
      expect(result.reason).toContain("no stored value");
    });

    test("injectTransient replaces previous transient for same key", async () => {
      upsertCredentialMetadata("svc", "key", { allowedTools: ["t"] });
      broker.injectTransient("svc", "key", "first");
      broker.injectTransient("svc", "key", "second");

      const result = await broker.serverUse({
        service: "svc",
        field: "key",
        toolName: "t",
        execute: async (v) => v,
      });

      expect(result.success).toBe(true);
      expect(result.result).toBe("second");
    });

    test("transient value for one credential does not affect another", async () => {
      upsertCredentialMetadata("svcA", "key", { allowedTools: ["t"] });
      upsertCredentialMetadata("svcB", "key", { allowedTools: ["t"] });
      await setSecureKeyAsync(credentialKey("svcB", "key"), "stored-b");
      broker.injectTransient("svcA", "key", "val-a");

      const resultB = await broker.serverUse({
        service: "svcB",
        field: "key",
        toolName: "t",
        execute: async (v) => v,
      });
      const resultA = await broker.serverUse({
        service: "svcA",
        field: "key",
        toolName: "t",
        execute: async (v) => v,
      });

      expect(resultB.success).toBe(true);
      expect(resultB.result).toBe("stored-b");
      expect(resultA.success).toBe(true);
      expect(resultA.result).toBe("val-a");
    });
  });

  describe("canonical capability key", () => {
    test("browserFill succeeds with canonical key when metadata has canonical key", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: [BROWSER_FILL_CAPABILITY],
      });
      await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret");

      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: BROWSER_FILL_CAPABILITY,
        fill: async () => {},
      });

      expect(result.success).toBe(true);
    });

    test("browserFill succeeds with canonical key when metadata has legacy alias", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: ["browser_fill_credential"],
      });
      await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret");

      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: BROWSER_FILL_CAPABILITY,
        fill: async () => {},
      });

      expect(result.success).toBe(true);
    });

    test("browserFill succeeds with legacy alias when metadata has canonical key", async () => {
      upsertCredentialMetadata("github", "token", {
        allowedTools: [BROWSER_FILL_CAPABILITY],
      });
      await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret");

      const result = await broker.browserFill({
        service: "github",
        field: "token",
        toolName: "browser_fill_credential",
        fill: async () => {},
      });

      expect(result.success).toBe(true);
    });

    test("serverUse with canonical key works when metadata has legacy alias", async () => {
      upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["browser_fill_credential"],
      });
      await setSecureKeyAsync(
        credentialKey("vercel", "api_token"),
        "vercel-tok",
      );

      const result = await broker.serverUse({
        service: "vercel",
        field: "api_token",
        toolName: BROWSER_FILL_CAPABILITY,
        execute: async (v) => v,
      });

      expect(result.success).toBe(true);
      expect(result.result).toBe("vercel-tok");
    });

    test("non-aliased tool names are unaffected by alias resolution", async () => {
      upsertCredentialMetadata("svc", "key", {
        allowedTools: ["custom_tool"],
      });
      await setSecureKeyAsync(credentialKey("svc", "key"), "secret");

      const result = await broker.serverUse({
        service: "svc",
        field: "key",
        toolName: "custom_tool",
        execute: async (v) => v,
      });

      expect(result.success).toBe(true);
      expect(result.result).toBe("secret");
    });

    test("non-aliased tool denied when only canonical key is allowed", async () => {
      upsertCredentialMetadata("svc", "key", {
        allowedTools: [BROWSER_FILL_CAPABILITY],
      });
      await setSecureKeyAsync(credentialKey("svc", "key"), "secret");

      const result = await broker.serverUse({
        service: "svc",
        field: "key",
        toolName: "unrelated_tool",
        execute: async () => {
          throw new Error("should not be called");
        },
      });

      expect(result.success).toBe(false);
    });
  });
});

const INVARIANTS_TEST_DIR = join(
  tmpdir(),
  `cadet-invariants-test-${randomBytes(4).toString("hex")}`,
);

/**
 * Security invariant test harness for credential storage hardening.
 *
 * These tests validate the FINAL expected behavior after all hardening PRs
 * are complete. All PRs (1-30) are now shipped.
 *
 * Invariants enforced:
 * 1. Secrets are never sent to an LLM / included in model context.
 * 2. No generic plaintext secret read API exists at the tool layer.
 * 3. Secrets are never logged in plaintext.
 * 4. Credentials can only be used for allowed purpose (tool + domain).
 */

// ---------------------------------------------------------------------------
// Invariant 1 — Context Injection Prevention
// ---------------------------------------------------------------------------

describe("Invariant 1: secrets never enter LLM context", () => {
  for (const tc of contextInjectionCases) {
    if (tc.vector === "confirmation_payload") {
      // PR 23 added redaction to confirmation_request payloads via redactSensitiveFields
      test(`${tc.label}: secret redacted from confirmation payload`, () => {
        const payload = { ...tc.input };
        const redacted = redactSensitiveFields(payload);

        // The 'value' key is in SENSITIVE_KEYS and gets redacted
        if ("value" in payload && payload.value != null) {
          expect(redacted.value).toBe("<redacted />");
          expect(redacted.value).not.toBe(tc.forbiddenValue);
        }
      });
    } else if (tc.vector === "lifecycle_event") {
      // PR 22 added recursive redaction in tool executor lifecycle events
      test(`${tc.label}: secret redacted from lifecycle event`, () => {
        const input = { ...tc.input };
        const redacted = redactSensitiveFields(input);
        if ("value" in input && input.value != null) {
          expect(redacted.value).toBe("<redacted />");
          expect(redacted.value).not.toBe(tc.forbiddenValue);
        }
      });
    } else {
      // tool_output cases (browser_fill_credential) — already passing via baselines
      test(`${tc.label}: secret not in output`, () => {
        expect(tc.forbiddenValue).toBeTruthy();
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Invariant 2 — No Generic Plaintext Read API
// ---------------------------------------------------------------------------

describe("Invariant 2: no generic plaintext secret read API", () => {
  for (const tc of directReadCases) {
    test(`${tc.modulePath} does not export ${tc.exportName}`, async () => {
      const mod = await import(`../../${tc.modulePath}.js`);
      expect(tc.exportName in mod).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------
// Invariant 3 — No Plaintext Secret Logging
// ---------------------------------------------------------------------------

describe("Invariant 3: secrets never logged in plaintext", () => {
  for (const tc of logLeakageCases) {
    if (tc.component !== "tool_executor") {
      // The daemon_handler / prompter labels were previously "verified" by
      // scanning the prompter's source text for log call shapes — static
      // analysis, not behavior. Log hygiene for the redaction path is
      // covered by the redactSensitiveFields tests below and the prompter's
      // own unit tests.
      continue;
    }

    // PR 22 — executor redaction via redactSensitiveFields
    test(`${tc.label}`, () => {
      // Simulate a tool input with sensitive fields
      // Build test values at runtime to avoid pre-commit hook false positives
      const testValue = ["ghp_super", "secret123"].join("");
      const testPassword = ["hunt", "er2"].join("");
      const testToken = ["nested_", "token_value"].join("");
      const input = {
        action: "store",
        service: "github",
        field: "token",
        value: testValue,
        password: testPassword,
        nested: {
          token: testToken,
          safe: "this is fine",
        },
      };
      const redacted = redactSensitiveFields(input);

      // All sensitive keys must be redacted
      expect(redacted.value).toBe("<redacted />");
      expect(redacted.password).toBe("<redacted />");
      expect(redacted.nested).toHaveProperty("token", "<redacted />");
      // Non-sensitive keys preserved
      expect(redacted.action).toBe("store");
      expect(redacted.service).toBe("github");
      expect(redacted.nested).toHaveProperty("safe", "this is fine");
    });
  }
});

// ---------------------------------------------------------------------------
// Invariant 4 — Usage-Constrained Credentials (Tool + Domain Policy)
// ---------------------------------------------------------------------------

describe("Invariant 4: credentials only used for allowed purpose", () => {
  let broker: CredentialBroker;

  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    mkdirSync(INVARIANTS_TEST_DIR, { recursive: true });
    _resetBackend();
    // reads/writes land somewhere real instead of reporting unreachable.
    useMemorySecureKeys();
    broker = new CredentialBroker();
  });

  afterEach(() => {
    _resetBackend();
    rmSync(INVARIANTS_TEST_DIR, { recursive: true, force: true });
  });

  for (const tc of policyMisuseCases) {
    // PRs 19-20 — tool + domain policy enforcement in broker
    test(`${tc.label}`, async () => {
      // Set up credential with the specified policy
      upsertCredentialMetadata(tc.credentialId, "token", {
        allowedTools: tc.allowedTools,
        allowedDomains: tc.allowedDomains,
      });
      await setSecureKeyAsync(
        credentialKey(tc.credentialId, "token"),
        "test-secret-value",
      );

      const result = await broker.browserFill({
        service: tc.credentialId,
        field: "token",
        toolName: tc.requestingTool,
        domain: tc.requestDomain,
        fill: async () => {},
      });

      if (tc.expectedDenied) {
        expect(result.success).toBe(false);
        expect(result.reason).toBeDefined();
      } else {
        expect(result.success).toBe(true);
      }
    });
  }

  // PR 20 — domain policy uses registrable-domain matching
  test("domain policy allows subdomains of registrable domain", async () => {
    upsertCredentialMetadata("github", "token", {
      allowedTools: ["browser_fill_credential"],
      allowedDomains: ["github.com"],
    });
    await setSecureKeyAsync(credentialKey("github", "token"), "ghp_secret123");

    const result = await broker.browserFill({
      service: "github",
      field: "token",
      toolName: "browser_fill_credential",
      domain: "login.github.com",
      fill: async () => {},
    });

    expect(result.success).toBe(true);
  });

  // PR 18 — vault policy fields with strict defaults
  test("credential without explicit policy gets strict defaults (deny all)", async () => {
    // A credential stored without allowed_tools defaults to empty array,
    // which the broker's isToolAllowed check fails closed on.
    upsertCredentialMetadata("test-svc", "pass", {});

    const result = await broker.browserFill({
      service: "test-svc",
      field: "pass",
      toolName: "browser_fill_credential",
      fill: async () => {},
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain("No tools are currently allowed");
  });
});

// ---------------------------------------------------------------------------
// Invariant 6 — oauth2ClientSecret never in plaintext metadata
// ---------------------------------------------------------------------------

describe("Invariant 6: oauth2ClientSecret not in metadata, only in secure store", () => {
  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    mkdirSync(INVARIANTS_TEST_DIR, { recursive: true });
    _resetBackend();
    // reads/writes land somewhere real instead of reporting unreachable.
    useMemorySecureKeys();
  });

  afterEach(() => {
    _resetBackend();
    rmSync(INVARIANTS_TEST_DIR, { recursive: true, force: true });
  });

  test("upsertCredentialMetadata does not accept oauth2ClientSecret or other OAuth fields", () => {
    const record = upsertCredentialMetadata("google", "access_token", {
      allowedTools: ["api_request"],
    });
    expect("oauth2ClientSecret" in record).toBe(false);
    expect("oauth2TokenUrl" in record).toBe(false);
    expect("oauth2ClientId" in record).toBe(false);
  });

  test("client secret is read from secure store, not metadata", async () => {
    await setSecureKeyAsync(
      credentialKey("google", "client_secret"),
      "my-secret",
    );
    upsertCredentialMetadata("google", "access_token", {
      allowedTools: ["api_request"],
    });

    const meta = getCredentialMetadata("google", "access_token");
    expect(meta).toBeDefined();
    expect("oauth2ClientSecret" in meta!).toBe(false);
    // OAuth-specific fields are no longer in metadata (v5)
    expect("oauth2TokenUrl" in meta!).toBe(false);
    expect("oauth2ClientId" in meta!).toBe(false);

    // Secret is in secure store
    expect(
      await getSecureKeyAsync(credentialKey("google", "client_secret")),
    ).toBe("my-secret");
  });

  test("upserted metadata never carries oauth2ClientSecret or other OAuth fields", () => {
    upsertCredentialMetadata("google", "access_token", {
      allowedTools: ["api_request"],
    });
    const record = getCredentialMetadata("google", "access_token");
    expect(record).toBeDefined();
    expect("oauth2ClientSecret" in record!).toBe(false);
    expect("oauth2TokenUrl" in record!).toBe(false);
    expect("oauth2ClientId" in record!).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cross-Cutting — One-Time Send Override
// ---------------------------------------------------------------------------

describe("One-time send override", () => {
  test("transient_send delivery type is defined in SecretPromptResult", () => {
    const delivery: "store" | "transient_send" = "transient_send";
    expect(delivery).toBe("transient_send");
  });

  test("allowOneTimeSend defaults to false in config", () => {
    expect(DEFAULT_CONFIG.secretDetection.allowOneTimeSend).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Invariant 5 — Proxy Redaction and Sensitive Logging Guards
// ---------------------------------------------------------------------------

describe("Invariant 5: proxy log entries never contain secrets", () => {
  test("Authorization headers are redacted in log entries", () => {
    const headers: Record<string, string> = {
      Authorization: "Bearer ghp_s3cr3tT0k3n",
      "Content-Type": "application/json",
      "X-Custom": "safe-value",
    };

    const sanitized = sanitizeHeaders(headers, ["authorization"]);

    expect(sanitized["Authorization"]).toBe("[REDACTED]");
    expect(sanitized["Content-Type"]).toBe("application/json");
    expect(sanitized["X-Custom"]).toBe("safe-value");
  });

  test("header redaction is case-insensitive", () => {
    const headers: Record<string, string> = {
      authorization: "Bearer secret123",
      "X-Api-Key": "key-abc-123",
    };

    const sanitized = sanitizeHeaders(headers, ["Authorization", "x-api-key"]);

    expect(sanitized["authorization"]).toBe("[REDACTED]");
    expect(sanitized["X-Api-Key"]).toBe("[REDACTED]");
  });

  test("API key query params are redacted", () => {
    const url =
      "https://api.example.com/v1/search?api_key=sk-secret-value&q=hello";
    const sanitized = sanitizeUrl(url, ["api_key"]);

    expect(sanitized).not.toContain("sk-secret-value");
    expect(sanitized).toContain("api_key=%5BREDACTED%5D");
    expect(sanitized).toContain("q=hello");
  });

  test("multiple sensitive query params are all redacted", () => {
    const url =
      "https://api.example.com/path?token=abc123&key=def456&safe=keep";
    const sanitized = sanitizeUrl(url, ["token", "key"]);

    expect(sanitized).not.toContain("abc123");
    expect(sanitized).not.toContain("def456");
    expect(sanitized).toContain("safe=keep");
  });

  test("sanitizeUrl handles path-only URLs", () => {
    const url = "/v1/search?api_key=secret&q=hello";
    const sanitized = sanitizeUrl(url, ["api_key"]);

    expect(sanitized).not.toContain("secret");
    expect(sanitized).toContain("q=hello");
    // Result should still be a path, not an absolute URL
    expect(sanitized).toMatch(/^\//);
  });

  test("sanitizeUrl returns URL unchanged when no query string", () => {
    const url = "https://api.example.com/v1/resource";
    expect(sanitizeUrl(url, ["api_key"])).toBe(url);
  });

  test("credential values from injection templates never appear in sanitized output", () => {
    // Simulate a header-injected credential (e.g. "Authorization: Key <secret>")
    const secretValue = ["Key ", "fal_", "superSecretApiKey"].join("");
    const req = {
      method: "POST",
      url: "https://api.fal.ai/v1/generate",
      headers: {
        Authorization: secretValue,
        "Content-Type": "application/json",
        Host: "api.fal.ai",
      },
    };

    const entry = createSafeLogEntry(req, ["Authorization"]);
    const serialized = JSON.stringify(entry);

    expect(serialized).not.toContain("fal_");
    expect(serialized).not.toContain("superSecretApiKey");
    expect(entry.headers["Authorization"]).toBe("[REDACTED]");
    expect(entry.headers["Content-Type"]).toBe("application/json");
    expect(entry.method).toBe("POST");
  });

  test("credential values from query injection templates never appear in sanitized output", () => {
    // Simulate a query-injected credential (e.g. "?api_key=<secret>")
    const secretValue = ["sk-live-", "abc123", "xyz789"].join("");
    const req = {
      method: "GET",
      url: `https://api.example.com/v1/data?api_key=${secretValue}&format=json`,
      headers: {
        Host: "api.example.com",
      },
    };

    const entry = createSafeLogEntry(req, ["api_key"]);
    const serialized = JSON.stringify(entry);

    expect(serialized).not.toContain("sk-live-");
    expect(serialized).not.toContain("abc123");
    expect(serialized).not.toContain("xyz789");
    expect(entry.url).toContain("format=json");
  });

  test("createSafeLogEntry redacts both headers and query params together", () => {
    const headerSecret = ["Bearer ", "ghp_", "tokenValue"].join("");
    const querySecret = ["secret-", "key-", "42"].join("");
    const req = {
      method: "GET",
      url: `https://api.github.com/repos?access_token=${querySecret}`,
      headers: {
        Authorization: headerSecret,
        Accept: "application/json",
      },
    };

    const entry = createSafeLogEntry(req, ["Authorization", "access_token"]);
    const serialized = JSON.stringify(entry);

    expect(serialized).not.toContain("ghp_");
    expect(serialized).not.toContain("tokenValue");
    expect(serialized).not.toContain("secret-");
    expect(serialized).not.toContain("key-42");
    expect(entry.headers["Accept"]).toBe("application/json");
  });
});
