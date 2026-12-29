import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useCesRecordServer } from "../__tests__/helpers/ces-record-server.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { useTestEnv } from "../__tests__/helpers/test-env.js";
import { cesRecordBackend } from "./ces-rpc-record-backend.js";
import {
  _resetBackend,
  deleteSecureKeyAsync,
  getActiveBackendName,
  getProviderKeyAsync,
  getSecureKeyAsync,
  getSecureKeyResultAsync,
  listSecureKeysAsync,
  setSecureKeyAsync,
  setSecureKeyBackendForTesting,
} from "./secure-keys.js";

// The test server IS the CES sibling. Tests whose premise is "no CES
// reachable" stop it; tests that need a live backend restart it.
const session = useCesRecordServer();

describe("secure-keys", () => {
  let memoryKeys: Record<string, string>;

  useTestEnv("IS_CONTAINERIZED", "CES_CREDENTIAL_URL");
  beforeEach(() => {
    _resetBackend();
  });

  afterEach(async () => {
    await cesRecordBackend.close().catch(() => {});
    session.secrets.clear();
    session.records.clear();
    session.failSet = false;
    session.failList = false;
    if (!session.listening) {
      await session.start();
    }
    _resetBackend();
    // Clear any memory-backend pin a describe installed.
    setSecureKeyBackendForTesting(undefined);
  });

  // -----------------------------------------------------------------------
  // CRUD operations (through the pinned backend)
  // -----------------------------------------------------------------------
  describe("CRUD with the pinned backend", () => {
    beforeEach(() => {
      memoryKeys = useMemorySecureKeys();
    });

    test("set and get a key", async () => {
      await setSecureKeyAsync("openai", "sk-openai-789");
      expect(await getSecureKeyAsync("openai")).toBe("sk-openai-789");
    });

    test("get returns undefined for nonexistent key", async () => {
      expect(await getSecureKeyAsync("nonexistent")).toBeUndefined();
    });

    test("delete removes a key", async () => {
      await setSecureKeyAsync("gemini", "gem-key");
      expect(await deleteSecureKeyAsync("gemini")).toBe("deleted");
      expect(await getSecureKeyAsync("gemini")).toBeUndefined();
    });

    test("delete returns not-found for nonexistent key", async () => {
      expect(await deleteSecureKeyAsync("missing")).toBe("not-found");
    });
  });

  // -----------------------------------------------------------------------
  // No CES backend ready → unreachable, never absent
  // -----------------------------------------------------------------------
  describe("no CES backend ready", () => {
    beforeEach(async () => {
      await session.stop();
    });

    test("reads report unreachable (indeterminate)", async () => {
      _resetBackend();

      const result = await getSecureKeyResultAsync("openai");
      expect(result.value).toBeUndefined();
      // unreachable → presence indeterminate, NEVER absent.
      expect(result.unreachable).toBe(true);
      // Unreachable results are never cached — nothing is resolved.
      expect(getActiveBackendName()).toBe("none");
    });

    test("fails bounded when no CES socket is present", async () => {
      _resetBackend();

      const start = Date.now();
      await getSecureKeyAsync("openai");
      // The record backend's discovery polls ~3s to absorb a CES restart,
      // so the failure is bounded, not instant.
      expect(Date.now() - start).toBeLessThan(5_000);
      expect(getActiveBackendName()).toBe("none");
    });

    test("writes fail while unreachable", async () => {
      _resetBackend();

      const ok = await setSecureKeyAsync("api-key", "new-value");
      expect(ok).toBe(false);
    });

    test("delete reports an error while unreachable", async () => {
      _resetBackend();

      const result = await deleteSecureKeyAsync("api-key");
      expect(result).toBe("error");
    });

    test("list reports unreachable (empty accounts)", async () => {
      _resetBackend();

      const result = await listSecureKeysAsync();
      expect(result.unreachable).toBe(true);
      expect(result.accounts).toEqual([]);
    });

    test("a ready CES client wins the next read", async () => {
      _resetBackend();
      expect((await getSecureKeyResultAsync("openai")).unreachable).toBe(true);

      await session.start();
      await cesRecordBackend.close(); // fresh start: clear the failure cooldown
      await cesRecordBackend.ensureClient();

      const afterAttach = await getSecureKeyResultAsync("openai");
      expect(afterAttach.unreachable).toBe(false);
      expect(getActiveBackendName()).toBe("ces-rpc");
    });
  });

  // -----------------------------------------------------------------------
  // listSecureKeysAsync — single-backend key listing
  // -----------------------------------------------------------------------
  describe("listSecureKeysAsync", () => {
    beforeEach(() => {
      memoryKeys = useMemorySecureKeys();
    });

    test("returns the pinned backend's keys", async () => {
      memoryKeys["enc-key-1"] = "val1";
      memoryKeys["enc-key-2"] = "val2";

      const result = await listSecureKeysAsync();
      expect(result.unreachable).toBe(false);
      expect(result.accounts).toContain("enc-key-1");
      expect(result.accounts).toContain("enc-key-2");
      expect(result.accounts.length).toBe(2);
    });

    test("returns empty accounts when the store is empty", async () => {
      const result = await listSecureKeysAsync();
      expect(result).toEqual({ accounts: [], unreachable: false });
    });
  });

  // -----------------------------------------------------------------------
  // getSecureKeyResultAsync — richer result with unreachable flag
  // -----------------------------------------------------------------------
  describe("getSecureKeyResultAsync", () => {
    beforeEach(() => {
      memoryKeys = useMemorySecureKeys();
    });

    test("returns value and unreachable false on success", async () => {
      memoryKeys["api-key"] = "stored-value";

      const result = await getSecureKeyResultAsync("api-key");
      expect(result.value).toBe("stored-value");
      expect(result.unreachable).toBe(false);
    });

    test("returns unreachable false when key missing (backend reachable)", async () => {
      const result = await getSecureKeyResultAsync("missing-key");
      expect(result.value).toBeUndefined();
      expect(result.unreachable).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Containerized pod with no ready CES backend
  // -----------------------------------------------------------------------
  //
  // On a pod the local file store does not exist (and no process has one).
  // When no CES path is ready, reads must report the store as unreachable
  // (presence indeterminate) rather than absent. A provisioned credential
  // is never reported as "no key". The unreachable result must not pin
  // forever: once a CES client arrives, the next read routes through it.
  describe("containerized pod with no ready CES backend", () => {
    beforeEach(async () => {
      await session.stop();
    });

    test("reads report unreachable (indeterminate), never absent", async () => {
      process.env.IS_CONTAINERIZED = "1";
      delete process.env.CES_CREDENTIAL_URL;
      _resetBackend();

      const result = await getSecureKeyResultAsync("openai");
      expect(result.value).toBeUndefined();
      // unreachable → presence indeterminate, NEVER absent.
      expect(result.unreachable).toBe(true);
    });

    test("does not pin the unreachable result: a ready CES client wins the next read", async () => {
      process.env.IS_CONTAINERIZED = "1";
      delete process.env.CES_CREDENTIAL_URL;
      _resetBackend();

      expect((await getSecureKeyResultAsync("openai")).unreachable).toBe(true);

      // The record backend's session comes up (cooldown elapsed).
      await session.start();
      await cesRecordBackend.close(); // fresh start: clear the failure cooldown
      await cesRecordBackend.ensureClient();

      const afterAttach = await getSecureKeyResultAsync("openai");
      expect(afterAttach.unreachable).toBe(false);
      expect(getActiveBackendName()).toBe("ces-rpc");
    });
  });
});

/**
 * Regression test for the env-var fallback in `getProviderKeyAsync`.
 *
 * PR #27126 introduced `getLlmProviderEnvVar` which is LLM-scoped only.
 * After that PR, calls like `getProviderKeyAsync("brave")`,
 * `getProviderKeyAsync("perplexity")`, and other search-provider keys stopped
 * resolving the env var when the secure store was empty, breaking web-search
 * for users with env-var-sourced search keys. The fix routes the fallback
 * through `getAnyProviderEnvVar` which consults both the LLM catalog and the
 * search-provider map.
 */
describe("getProviderKeyAsync env-var fallback (regression #27126)", () => {
  const SAVED_ENV: Record<string, string | undefined> = {};
  const MANAGED_VARS = [
    "BRAVE_API_KEY",
    "PERPLEXITY_API_KEY",
    "TAVILY_API_KEY",
    "FIRECRAWL_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
  ];

  beforeEach(() => {
    _resetBackend();
    useMemorySecureKeys();

    // Snapshot env so each test starts clean.
    for (const name of MANAGED_VARS) {
      SAVED_ENV[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    _resetBackend();
    for (const name of MANAGED_VARS) {
      const saved = SAVED_ENV[name];
      if (saved === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved;
      }
    }
  });

  test("returns BRAVE_API_KEY from process.env when secure store is empty", async () => {
    process.env.BRAVE_API_KEY = "brave-env-test";
    expect(await getProviderKeyAsync("brave")).toBe("brave-env-test");
  });

  test("returns PERPLEXITY_API_KEY from process.env when secure store is empty", async () => {
    process.env.PERPLEXITY_API_KEY = "pplx-env-test";
    expect(await getProviderKeyAsync("perplexity")).toBe("pplx-env-test");
  });

  test("returns TAVILY_API_KEY from process.env when secure store is empty", async () => {
    process.env.TAVILY_API_KEY = "tavily-env-test";
    expect(await getProviderKeyAsync("tavily")).toBe("tavily-env-test");
  });

  test("returns FIRECRAWL_API_KEY from process.env when secure store is empty", async () => {
    process.env.FIRECRAWL_API_KEY = "fc-env-test";
    expect(await getProviderKeyAsync("firecrawl")).toBe("fc-env-test");
  });

  test("returns ANTHROPIC_API_KEY from process.env when secure store is empty (LLM regression)", async () => {
    process.env.ANTHROPIC_API_KEY = "anthropic-env-test";
    expect(await getProviderKeyAsync("anthropic")).toBe("anthropic-env-test");
  });

  test("returns OPENAI_API_KEY from process.env when secure store is empty (LLM regression)", async () => {
    process.env.OPENAI_API_KEY = "openai-env-test";
    expect(await getProviderKeyAsync("openai")).toBe("openai-env-test");
  });

  test("returns undefined for unknown provider even if any env var is set", async () => {
    process.env.BRAVE_API_KEY = "brave-env-test";
    expect(await getProviderKeyAsync("unknown-provider")).toBeUndefined();
  });

  test("returns undefined for keyless ollama even if env has unrelated keys", async () => {
    process.env.BRAVE_API_KEY = "brave-env-test";
    expect(await getProviderKeyAsync("ollama")).toBeUndefined();
  });
});
