import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
// ---------------------------------------------------------------------------
// Mock logger
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Use encrypted backend with a temp store path
// ---------------------------------------------------------------------------
import { _resetBackend } from "../../security/secure-keys.js";

const TEST_DIR = join(
  tmpdir(),
  `cadet-broker-fill-test-${randomBytes(4).toString("hex")}`,
);

// ---------------------------------------------------------------------------
// Mock registry to avoid double-registration
// ---------------------------------------------------------------------------

mock.module("../registry.js", () => ({
  registerTool: () => {},
}));

// ---------------------------------------------------------------------------
// Imports under test
// ---------------------------------------------------------------------------

import { credentialKey } from "../../security/credential-key.js";
import { setSecureKeyAsync } from "../../security/secure-keys.js";
import { CredentialBroker } from "./broker.js";
import {
  _resetCredentialMetadataCacheForTests,
  upsertCredentialMetadata,
} from "./metadata-store.js";
import { BROWSER_FILL_CAPABILITY } from "./tool-policy.js";

afterAll(() => {
  mock.restore();
});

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

// ---------------------------------------------------------------------------
// Mock logger
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Use encrypted backend with a temp store path
// ---------------------------------------------------------------------------

const TEST_DIRCredentialBrokerServerUse = join(
  tmpdir(),
  `cadet-broker-server-use-test-${randomBytes(4).toString("hex")}`,
);

// ---------------------------------------------------------------------------
// Mock registry to avoid double-registration
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Imports under test
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tests — serverUse (publish_page / unpublish_page regression)
// ---------------------------------------------------------------------------

afterAll(() => {
  mock.restore();
});

describe("CredentialBroker.serverUse", () => {
  let broker: CredentialBroker;

  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    mkdirSync(TEST_DIRCredentialBrokerServerUse, { recursive: true });
    _resetBackend();
    useMemorySecureKeys();
    broker = new CredentialBroker();
  });

  afterEach(() => {
    _resetBackend();
    rmSync(TEST_DIRCredentialBrokerServerUse, { recursive: true, force: true });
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

mock.module("../registry.js", () => ({
  registerTool: () => {},
}));
