/**
 * Unit tests for the cache routes' handler semantics.
 *
 * Exercises the same in-memory cache store the routes back, invoking the
 * exported route handlers directly (no socket): the handlers are shared by
 * the HTTP and IPC transports, and the envelope/framing layers around them
 * are covered by route-error-envelope and the gateway suites.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  handleCacheDelete,
  handleCacheGet,
  handleCacheSet,
} from "../../runtime/routes/cache-routes.js";
import { clearCacheForTests } from "../../skills/skill-cache-store.js";

beforeEach(() => clearCacheForTests());
afterEach(() => clearCacheForTests());

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("cache routes", () => {
  // ── Set / Get round-trip ────────────────────────────

  test("set then get returns stored data", () => {
    const setResult = handleCacheSet({
      body: { data: { greeting: "hello" } },
    });
    expect(typeof setResult.key).toBe("string");
    expect(setResult.key.length).toBeGreaterThan(0);

    const getResult = handleCacheGet({ body: { key: setResult.key } });
    expect(getResult).toEqual({ data: { greeting: "hello" } });
  });

  // ── Explicit key upsert ─────────────────────────────

  test("set with explicit key upserts on second call", () => {
    const set1 = handleCacheSet({ body: { data: "first", key: "my-key" } });
    expect(set1.key).toBe("my-key");

    const set2 = handleCacheSet({ body: { data: "second", key: "my-key" } });
    expect(set2.key).toBe("my-key");

    const getResult = handleCacheGet({ body: { key: "my-key" } });
    expect(getResult).toEqual({ data: "second" });
  });

  // ── Delete ──────────────────────────────────────────

  test("delete returns deleted: true and makes later get return null", () => {
    handleCacheSet({ body: { data: 42, key: "to-delete" } });

    const delResult = handleCacheDelete({ body: { key: "to-delete" } });
    expect(delResult.deleted).toBe(true);

    const getResult = handleCacheGet({ body: { key: "to-delete" } });
    expect(getResult).toBeNull();
  });

  test("delete on non-existent key returns deleted: false", () => {
    const delResult = handleCacheDelete({ body: { key: "never-existed" } });
    expect(delResult.deleted).toBe(false);
  });

  // ── Get for non-existent key returns null ───────────

  test("get for non-existent key returns null", () => {
    const getResult = handleCacheGet({ body: { key: "does-not-exist" } });
    expect(getResult).toBeNull();
  });

  // ── Validation errors ───────────────────────────────

  test("cache_set rejects missing data field", () => {
    expect(() => handleCacheSet({ body: {} })).toThrow(/data is required/);
  });

  test("cache_set rejects empty key", () => {
    expect(() =>
      handleCacheSet({ body: { data: "value", key: "" } }),
    ).toThrow();
  });

  test("cache_set rejects non-positive ttl_ms", () => {
    expect(() =>
      handleCacheSet({ body: { data: "value", ttl_ms: 0 } }),
    ).toThrow();
  });

  test("cache_set rejects negative ttl_ms", () => {
    expect(() =>
      handleCacheSet({ body: { data: "value", ttl_ms: -100 } }),
    ).toThrow();
  });

  test("cache_set rejects non-integer ttl_ms", () => {
    expect(() =>
      handleCacheSet({ body: { data: "value", ttl_ms: 1.5 } }),
    ).toThrow();
  });

  test("cache_get rejects empty key", () => {
    expect(() => handleCacheGet({ body: { key: "" } })).toThrow();
  });

  test("cache_get rejects missing key", () => {
    expect(() => handleCacheGet({ body: {} })).toThrow();
  });

  test("cache_delete rejects empty key", () => {
    expect(() => handleCacheDelete({ body: { key: "" } })).toThrow();
  });

  // ── Structured payloads ─────────────────────────────

  test("supports nested structured data payloads", () => {
    const payload = {
      results: [
        { id: 1, name: "a", tags: ["x", "y"] },
        { id: 2, name: "b", tags: [] },
      ],
      meta: { total: 2, page: 1 },
    };

    handleCacheSet({ body: { data: payload, key: "structured" } });

    const getResult = handleCacheGet({ body: { key: "structured" } });
    expect(getResult).toEqual({ data: payload });
  });

  // ── TTL parameter accepted ──────────────────────────

  test("set with valid ttl_ms succeeds", () => {
    const result = handleCacheSet({
      body: { data: "ephemeral", ttl_ms: 5000 },
    });
    expect(result.key).toBeDefined();
  });
});
