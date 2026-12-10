/**
 * Unit tests for `buildProviderErrorResponsePayload` — the shared serializer
 * used by `handleProviderError` (daemon) and the wake-path `onEvent` to
 * record provider-rejected LLM calls in `llm_request_logs`.
 *
 * The serializer's job: take an arbitrary thrown `Error`, return a
 * structured `{ error: {...} }` object whose fields are queryable in the
 * LLM inspector and that round-trips cleanly through `JSON.stringify`.
 * The `error` key wrap is load-bearing — it mirrors a successful row's
 * `usage.rawResponse` shape so an inspector consumer can branch on
 * `responsePayload.error` vs the success shape without re-parsing.
 *
 * Coverage:
 *  - `ProviderError` with full metadata (provider, statusCode, retryAfterMs).
 *  - `ProviderError` without optional metadata.
 *  - Non-provider `AssistantError` (carries `code` but not provider fields).
 *  - Plain `Error` (degrades to `{name, message}`).
 *  - Custom `Error` subclass with overridden `name` is preserved.
 *
 * Each test stringifies and re-parses the payload so the on-disk shape
 * (what eventually lands in the `responsePayload` column) is what we
 * assert on, not the JS object identity.
 */

import { describe, expect, test } from "bun:test";

import { buildProviderErrorResponsePayload } from "../persistence/llm-request-log-store.js";
import { AssistantError, ErrorCode, ProviderError } from "./errors.js";
import {
  extractRetryAfterMs,
  getHttpRetryDelay,
  MAX_RETRY_AFTER_MS,
  parseRetryAfterMs,
} from "./retry.js";

function persisted(err: Error): {
  error: Record<string, unknown>;
  rawResponse?: unknown;
} {
  // Round-trip through JSON to assert on the actual stored shape, not the
  // in-memory object reference.
  return JSON.parse(JSON.stringify(buildProviderErrorResponsePayload(err)));
}

describe("buildProviderErrorResponsePayload", () => {
  test("ProviderError with statusCode + retryAfterMs serializes every queryable field", () => {
    const err = new ProviderError(
      "Anthropic API error (429): rate limited",
      "anthropic",
      429,
      { retryAfterMs: 1500 },
    );
    const got = persisted(err);
    expect(got).toEqual({
      error: {
        name: "ProviderError",
        message: "Anthropic API error (429): rate limited",
        code: ErrorCode.PROVIDER_ERROR,
        provider: "anthropic",
        statusCode: 429,
        retryAfterMs: 1500,
      },
    });
  });

  test("ProviderError serializes upstream provider error metadata when present", () => {
    const err = new ProviderError(
      "OpenAI API error (401): Invalid API key provided",
      "openai",
      401,
      {
        apiErrorCode: "invalid_api_key",
        apiErrorType: "invalid_request_error",
        apiErrorParam: "api_key",
        requestId: "req_abc123",
      },
    );
    const got = persisted(err);
    expect(got).toEqual({
      error: {
        name: "ProviderError",
        message: "OpenAI API error (401): Invalid API key provided",
        code: ErrorCode.PROVIDER_ERROR,
        provider: "openai",
        statusCode: 401,
        apiErrorCode: "invalid_api_key",
        apiErrorType: "invalid_request_error",
        apiErrorParam: "api_key",
        requestId: "req_abc123",
      },
    });
  });

  test("ProviderError without optional metadata omits statusCode + retryAfterMs", () => {
    const err = new ProviderError(
      "Gemini API error: surprise internal state",
      "gemini",
    );
    const got = persisted(err);
    expect(got).toEqual({
      error: {
        name: "ProviderError",
        message: "Gemini API error: surprise internal state",
        code: ErrorCode.PROVIDER_ERROR,
        provider: "gemini",
      },
    });
    // Explicit assertion: omitted fields aren't present as `null` either —
    // the inspector should be able to test `'statusCode' in error` reliably.
    expect("statusCode" in got.error).toBe(false);
    expect("retryAfterMs" in got.error).toBe(false);
  });

  test("non-provider AssistantError carries the ErrorCode but no provider fields", () => {
    // Tool errors / permission denials are technically also AssistantErrors;
    // we just want to confirm the generic AssistantError branch produces a
    // sensible row rather than silently degrading to a plain Error shape.
    const err = new AssistantError(
      "internal state corrupted",
      ErrorCode.INTERNAL_ERROR,
    );
    const got = persisted(err);
    expect(got).toEqual({
      error: {
        name: "AssistantError",
        message: "internal state corrupted",
        code: ErrorCode.INTERNAL_ERROR,
      },
    });
    expect("provider" in got.error).toBe(false);
  });

  test("plain Error degrades to {name, message} with no code/provider noise", () => {
    const err = new Error("connection reset");
    const got = persisted(err);
    expect(got).toEqual({
      error: {
        name: "Error",
        message: "connection reset",
      },
    });
    expect("code" in got.error).toBe(false);
  });

  test("custom Error subclass with overridden name is preserved", () => {
    class TimeoutError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "TimeoutError";
      }
    }
    const got = persisted(new TimeoutError("provider timed out after 60s"));
    expect(got).toEqual({
      error: {
        name: "TimeoutError",
        message: "provider timed out after 60s",
      },
    });
  });

  test("captured JSON rawBody is attached as a parsed rawResponse sibling", () => {
    // So the inspector's Raw tab can render the actual upstream provider JSON
    // (like a successful row) instead of only the extracted error fields.
    const err = new ProviderError(
      "Together AI API error (400): Model 'MiniMax-M3' is not supported.",
      "together",
      400,
      {
        apiErrorCode: "model_not_supported",
        rawBody: JSON.stringify({
          detail: "Model 'MiniMax-M3' is not supported.",
        }),
      },
    );
    const got = persisted(err);
    expect(got.error.apiErrorCode).toBe("model_not_supported");
    expect(got.rawResponse).toEqual({
      detail: "Model 'MiniMax-M3' is not supported.",
    });
  });

  test("non-JSON rawBody (HTML/text error page) is kept verbatim as a string", () => {
    const err = new ProviderError("Bad gateway", "openai", 400, {
      rawBody: "<html><body>upstream timeout</body></html>",
    });
    const got = persisted(err);
    expect(got.rawResponse).toBe("<html><body>upstream timeout</body></html>");
  });

  test("no captured rawBody omits the rawResponse sibling entirely", () => {
    const err = new ProviderError("rate limited", "anthropic", 429, {
      retryAfterMs: 1500,
    });
    const got = persisted(err);
    expect("rawResponse" in got).toBe(false);
  });

  test("ProviderError with statusCode 0 is still recorded (not coerced to undefined)", () => {
    // Defensive: `if (err.statusCode !== undefined)` correctly admits 0.
    // A raw `if (err.statusCode)` would drop it, so the test guards against
    // a regression to truthy-checking.
    const err = new ProviderError("weird provider", "fake", 0);
    const got = persisted(err);
    expect(got.error.statusCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs
// ---------------------------------------------------------------------------

describe("parseRetryAfterMs", () => {
  test("parses integer seconds", () => {
    expect(parseRetryAfterMs("30")).toBe(30_000);
  });

  test("parses fractional seconds", () => {
    expect(parseRetryAfterMs("1.5")).toBe(1_500);
  });

  test("returns undefined for non-numeric non-date string", () => {
    expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
  });

  test("parses HTTP-date format", () => {
    const futureDate = new Date(Date.now() + 60_000).toUTCString();
    const result = parseRetryAfterMs(futureDate);
    expect(result).toBeDefined();
    // Should be roughly 60 seconds (allow some tolerance for test execution time)
    expect(result!).toBeGreaterThan(55_000);
    expect(result!).toBeLessThan(65_000);
  });

  test("returns undefined for an elapsed HTTP-date so the caller backs off", () => {
    const pastDate = new Date(Date.now() - 10_000).toUTCString();
    expect(parseRetryAfterMs(pastDate)).toBeUndefined();
  });

  test("returns undefined for absent, blank, zero, and negative values", () => {
    for (const value of [null, undefined, "", "   ", "0", "-5"]) {
      expect(parseRetryAfterMs(value)).toBeUndefined();
    }
  });

  test("rejects numeric forms outside delta-seconds", () => {
    for (const value of ["0x10", "1e3", "Infinity", "30s"]) {
      expect(parseRetryAfterMs(value)).toBeUndefined();
    }
  });

  test("tolerates surrounding whitespace", () => {
    expect(parseRetryAfterMs(" 30 ")).toBe(30_000);
  });

  test("caps the wait at maxMs", () => {
    expect(parseRetryAfterMs("3600", MAX_RETRY_AFTER_MS)).toBe(
      MAX_RETRY_AFTER_MS,
    );
    const farDate = new Date(Date.now() + 3_600_000).toUTCString();
    expect(parseRetryAfterMs(farDate, MAX_RETRY_AFTER_MS)).toBe(
      MAX_RETRY_AFTER_MS,
    );
  });
});

// ---------------------------------------------------------------------------
// getHttpRetryDelay
// ---------------------------------------------------------------------------

describe("getHttpRetryDelay", () => {
  const withRetryAfter = (value: string) =>
    new Response(null, { status: 429, headers: { "retry-after": value } });

  test("honors an HTTP-date Retry-After", () => {
    const delay = getHttpRetryDelay(
      withRetryAfter(new Date(Date.now() + 5_000).toUTCString()),
      0,
    );
    expect(delay).toBeGreaterThan(3_000);
    expect(delay).toBeLessThanOrEqual(5_000);
  });

  test("caps a long Retry-After so the caller's turn is not stalled", () => {
    expect(getHttpRetryDelay(withRetryAfter("3600"), 0)).toBe(
      MAX_RETRY_AFTER_MS,
    );
  });

  test("backs off instead of retrying immediately on an unusable value", () => {
    for (const value of ["0", "soon"]) {
      expect(
        getHttpRetryDelay(withRetryAfter(value), 0, 1_000),
      ).toBeGreaterThanOrEqual(1_000);
    }
  });
});

// ---------------------------------------------------------------------------
// extractRetryAfterMs
// ---------------------------------------------------------------------------

describe("extractRetryAfterMs", () => {
  test("returns undefined for null/undefined headers", () => {
    expect(extractRetryAfterMs(null)).toBeUndefined();
    expect(extractRetryAfterMs(undefined)).toBeUndefined();
  });

  test("extracts from plain object headers (Anthropic SDK style)", () => {
    const headers = { "retry-after": "45" };
    expect(extractRetryAfterMs(headers)).toBe(45_000);
  });

  test("extracts from Headers instance (OpenAI SDK style)", () => {
    const headers = new Headers({ "retry-after": "10" });
    expect(extractRetryAfterMs(headers)).toBe(10_000);
  });

  test("extracts from Map-like object with .get()", () => {
    const headers = {
      get(key: string) {
        return key === "retry-after" ? "25" : null;
      },
    };
    expect(extractRetryAfterMs(headers)).toBe(25_000);
  });

  test("returns undefined when retry-after header is missing", () => {
    expect(extractRetryAfterMs({})).toBeUndefined();
    expect(extractRetryAfterMs(new Headers())).toBeUndefined();
  });

  test("returns undefined for non-object headers", () => {
    expect(extractRetryAfterMs(42)).toBeUndefined();
    expect(extractRetryAfterMs("string")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// ProviderError.retryAfterMs
// ---------------------------------------------------------------------------

describe("ProviderError.retryAfterMs", () => {
  test("stores retryAfterMs when provided in options", () => {
    const err = new ProviderError("rate limited", "anthropic", 429, {
      retryAfterMs: 30_000,
    });
    expect(err.retryAfterMs).toBe(30_000);
    expect(err.statusCode).toBe(429);
    expect(err.provider).toBe("anthropic");
  });

  test("retryAfterMs is undefined when not provided", () => {
    const err = new ProviderError("rate limited", "anthropic", 429);
    expect(err.retryAfterMs).toBeUndefined();
  });

  test("retryAfterMs is undefined with empty options", () => {
    const err = new ProviderError("error", "test", 500, {});
    expect(err.retryAfterMs).toBeUndefined();
  });

  test("preserves cause alongside retryAfterMs", () => {
    const cause = new Error("original");
    const err = new ProviderError("wrapped", "test", 429, {
      cause,
      retryAfterMs: 5_000,
    });
    expect(err.retryAfterMs).toBe(5_000);
    expect(err.cause).toBe(cause);
  });
});
