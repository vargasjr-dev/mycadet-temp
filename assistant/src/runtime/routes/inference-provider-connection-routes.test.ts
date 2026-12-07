import assert from "node:assert/strict";
/**
 * Tests for the inference provider connection route handlers.
 *
 * Covers:
 *   GET    /v1/inference/provider-connections          — list (empty, multiple, ?provider= filter)
 *   GET    /v1/inference/provider-connections/:name    — single, 404
 *   POST   /v1/inference/provider-connections          — create happy paths + 409 + 400 cases
 *   PATCH  /v1/inference/provider-connections/:name    — update auth, 404
 *   DELETE /v1/inference/provider-connections/:name    — happy path, 409 with profile ref, llm.default pin guard
 *   Auth   — 401 (missing key) and 403 (insufficient scope) via route-policy assertions
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

// ── Real imports ──────────────────────────────────────────────────────────────
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { LLMSchema } from "../../config/schemas/llm.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import { ProviderConnectionSchema } from "../../providers/inference/auth.js";
import {
  createConnection,
  getConnection,
} from "../../providers/inference/connections.js";
import { EndpointCheckSchema } from "../../providers/inference/endpoint-probe.js";
// Route policies are read directly off `route.policy` now (ATL-315
// followup) — no registry lookup.
import { BadRequestError, ConflictError, NotFoundError } from "./errors.js";
import { ROUTES } from "./inference-provider-connection-routes.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

// ── DB bootstrap ──────────────────────────────────────────────────────────────

await initializeDb();

// ── Helpers ───────────────────────────────────────────────────────────────────

// Keep every auth field visible to the exact comparisons below.
const connectionSchema = ProviderConnectionSchema.extend({
  auth: z.looseObject({ type: z.string() }),
}).loose();
const connectionListSchema = z.object({
  connections: z.array(connectionSchema),
});
const savedConnectionSchema = connectionSchema.extend({
  endpoint_check: EndpointCheckSchema.optional(),
});
const deletedConnectionSchema = z.strictObject({ ok: z.literal(true) });

function findHandler(operationId: string): RouteDefinition["handler"] {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

function findRoute(operationId: string): RouteDefinition {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route;
}

async function call(
  handler: RouteDefinition["handler"],
  args: RouteHandlerArgs,
): Promise<unknown> {
  return await handler(args);
}

function clearConnections(): void {
  getDb().delete(providerConnections).run();
}

function seedConnection(opts: {
  name: string;
  provider: string;
  auth: object;
}): void {
  const now = Date.now();
  getDb()
    .insert(providerConnections)
    .values({
      name: opts.name,
      provider: opts.provider,
      auth: JSON.stringify(opts.auth),
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  clearConnections();
  setConfig("llm", {});
});

// ── GET list ─────────────────────────────────────────────────────────────────

describe("GET inference/provider-connections (list)", () => {
  test("returns empty list when no connections exist", async () => {
    const result = connectionListSchema.parse(
      await call(findHandler("inference_provider_connections_list"), {}),
    );
    expect(result.connections).toEqual([]);
  });

  test("returns all connections when no filter", async () => {
    seedConnection({
      name: "conn-a",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    seedConnection({
      name: "conn-b",
      provider: "openai",
      auth: { type: "none" },
    });

    const result = connectionListSchema.parse(
      await call(findHandler("inference_provider_connections_list"), {}),
    );
    const names = result.connections.map((c) => c.name).sort();
    expect(names).toEqual(["conn-a", "conn-b"]);
  });

  test("filters by ?provider= query param", async () => {
    seedConnection({
      name: "ant-1",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    seedConnection({
      name: "oai-1",
      provider: "openai",
      auth: { type: "platform" },
    });

    const result = connectionListSchema.parse(
      await call(findHandler("inference_provider_connections_list"), {
        queryParams: { provider: "openai" },
      }),
    );
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0].name).toBe("oai-1");
    expect(result.connections[0].provider).toBe("openai");
  });

  test("returns empty list when provider filter matches nothing", async () => {
    seedConnection({
      name: "ant-1",
      provider: "anthropic",
      auth: { type: "platform" },
    });

    const result = connectionListSchema.parse(
      await call(findHandler("inference_provider_connections_list"), {
        queryParams: { provider: "gemini" },
      }),
    );
    expect(result.connections).toEqual([]);
  });
});

// ── GET single ────────────────────────────────────────────────────────────────

describe("GET inference/provider-connections/:name (single)", () => {
  test("returns connection when it exists", async () => {
    seedConnection({
      name: "my-conn",
      provider: "anthropic",
      auth: { type: "platform" },
    });

    const result = connectionSchema.parse(
      await call(findHandler("inference_provider_connections_get"), {
        pathParams: { name: "my-conn" },
      }),
    );
    expect(result.name).toBe("my-conn");
    expect(result.provider).toBe("anthropic");
    expect(result.auth).toEqual({ type: "platform" });
  });

  test("throws 404 when connection not found", async () => {
    await expect(
      call(findHandler("inference_provider_connections_get"), {
        pathParams: { name: "nonexistent" },
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

// ── POST create ───────────────────────────────────────────────────────────────

describe("POST inference/provider-connections (create)", () => {
  test("creates connection with api_key auth", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "my-anthropic",
          provider: "anthropic",
          auth: { type: "api_key", credential: "vault/anthropic/key" },
        },
      }),
    );

    expect(result.name).toBe("my-anthropic");
    expect(result.provider).toBe("anthropic");
    expect(result.auth).toEqual({
      type: "api_key",
      credential: "vault/anthropic/key",
    });
    expect(typeof result.createdAt).toBe("number");
  });

  test("creates connection with platform auth", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "managed-openai",
          provider: "cadet",
          auth: { type: "platform" },
        },
      }),
    );
    expect(result.auth).toEqual({ type: "platform" });
  });

  test("rejects platform auth on a real provider", async () => {
    const err = await call(
      findHandler("inference_provider_connections_create"),
      {
        body: {
          name: "managed-openai",
          provider: "openai",
          auth: { type: "platform" },
        },
      },
    ).catch((e: unknown) => e);

    assert(err instanceof BadRequestError, "Expected BadRequestError");
    expect(err.message).toContain("Cadet Cloud");
    expect(err.message).toContain("cadet");
  });

  test("rejects a chatgpt identity row under a non-canonical name", async () => {
    const err = await call(
      findHandler("inference_provider_connections_create"),
      {
        body: {
          name: "my-chatgpt",
          provider: "chatgpt",
          auth: { type: "oauth_subscription", credential: "credential/x" },
        },
      },
    ).catch((e: unknown) => e);

    assert(err instanceof BadRequestError, "Expected BadRequestError");
    expect(err.message).toContain("chatgpt-subscription");
  });

  test("rejects key auth on the chatgpt provider, derived or explicit", async () => {
    for (const body of [
      {
        name: "chatgpt-subscription",
        provider: "chatgpt",
        auth: { type: "api_key", credential: "vault/x" },
      },
      // No explicit auth: derivation would fall through to api_key.
      {
        name: "chatgpt-subscription",
        provider: "chatgpt",
        credential: "vault/x",
      },
    ]) {
      const err = await call(
        findHandler("inference_provider_connections_create"),
        { body },
      ).catch((e: unknown) => e);
      assert(err instanceof BadRequestError, "Expected BadRequestError");
      expect(err.message).toContain("sign-in");
    }
  });

  test("rejects subscription auth on a non-chatgpt provider", async () => {
    const err = await call(
      findHandler("inference_provider_connections_create"),
      {
        body: {
          name: "keyed-oauth",
          provider: "openai",
          auth: { type: "oauth_subscription", credential: "credential/x" },
        },
      },
    ).catch((e: unknown) => e);

    assert(err instanceof BadRequestError, "Expected BadRequestError");
    expect(err.message).toContain("chatgpt");
  });

  test("rejects key auth on the cadet provider", async () => {
    const err = await call(
      findHandler("inference_provider_connections_create"),
      {
        body: {
          name: "keyed-cadet",
          provider: "cadet",
          auth: { type: "api_key", credential: "vault/cadet/key" },
        },
      },
    ).catch((e: unknown) => e);

    assert(err instanceof BadRequestError, "Expected BadRequestError");
    expect(err.message).toContain("cadet");
  });

  test("creates connection with none auth (e.g. ollama)", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "ollama-local",
          provider: "ollama",
          auth: { type: "none" },
        },
      }),
    );
    expect(result.auth).toEqual({ type: "none" });
    expect(result.baseUrl).toBeNull();
  });

  test("creates an ollama connection with an optional base_url", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "ollama-remote",
          provider: "ollama",
          auth: { type: "none" },
          base_url: "http://192.168.1.50:11434/v1",
        },
      }),
    );
    expect(result.auth).toEqual({ type: "none" });
    expect(result.baseUrl).toBe("http://192.168.1.50:11434/v1");
  });

  test("updates an ollama connection base_url and can clear it", async () => {
    await call(findHandler("inference_provider_connections_create"), {
      body: {
        name: "ollama-editable",
        provider: "ollama",
        auth: { type: "none" },
      },
    });

    const updated = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "ollama-editable" },
        body: {
          auth: { type: "none" },
          base_url: "http://127.0.0.1:11434/v1",
        },
      }),
    );
    expect(updated.baseUrl).toBe("http://127.0.0.1:11434/v1");

    const cleared = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "ollama-editable" },
        body: {
          auth: { type: "none" },
          base_url: null,
        },
      }),
    );
    expect(cleared.baseUrl).toBeNull();
  });

  test("derives api_key auth from provider + credential when auth is omitted", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "derived-anthropic",
          provider: "anthropic",
          credential: "vault/anthropic/key",
        },
      }),
    );
    expect(result.auth).toEqual({
      type: "api_key",
      credential: "vault/anthropic/key",
    });
  });

  test("derives none auth for keyless providers when auth is omitted", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: { name: "derived-ollama", provider: "ollama" },
      }),
    );
    expect(result.auth).toEqual({ type: "none" });
  });

  test("derives platform auth for the cadet provider when auth is omitted", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: { name: "derived-cadet", provider: "cadet" },
      }),
    );
    expect(result.auth).toEqual({ type: "platform" });
  });

  test("stores an openai-compatible row pointed at opencode.ai as provider opencode", async () => {
    const created = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "opencode-go",
          provider: "openai-compatible",
          credential: "vault/opencode/key",
          base_url: "https://opencode.ai/zen/go/v1",
          models: [{ id: "mimo-v2.6-flash" }],
        },
      }),
    );
    expect(created.provider).toBe("opencode");
    expect(created.baseUrl).toBe("https://opencode.ai/zen/go/v1");

    const lookalike = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "lookalike",
          provider: "openai-compatible",
          base_url: "https://opencode.ai.evil.example/v1",
          models: [{ id: "m" }],
        },
      }),
    );
    expect(lookalike.provider).toBe("openai-compatible");
  });

  test("rejects a keyless openai-compatible row pointed at opencode.ai", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "opencode-keyless",
          provider: "openai-compatible",
          base_url: "https://opencode.ai/zen/v1",
          models: [{ id: "m" }],
        },
      }),
    ).rejects.toThrow(/Provider "opencode" requires an API key/);
  });

  test("rejects repointing an existing openai-compatible row at opencode.ai", async () => {
    await call(findHandler("inference_provider_connections_create"), {
      body: {
        name: "my-proxy",
        provider: "openai-compatible",
        base_url: "http://localhost:8080/v1",
        models: [{ id: "m" }],
      },
    });
    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "my-proxy" },
        body: { base_url: "https://opencode.ai/zen/v1" },
      }),
    ).rejects.toThrow(/needs an "opencode" connection/);
  });

  test("rejects a whitespace-only label", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "blank-label",
          provider: "openai-compatible",
          label: "   ",
          base_url: "http://localhost:1234/v1",
          models: [{ id: "my-model" }],
        },
      }),
    ).rejects.toThrow(/non-blank string or null/);
  });

  test("rejects a custom-provider label matching a built-in provider", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "sneaky",
          provider: "openai-compatible",
          label: "Anthropic",
          base_url: "http://localhost:1234/v1",
          models: [{ id: "my-model" }],
        },
      }),
    ).rejects.toThrow(/belongs to a built-in provider/);
  });

  test("rejects a custom-provider label duplicating another custom provider", async () => {
    await call(findHandler("inference_provider_connections_create"), {
      body: {
        name: "first-endpoint",
        provider: "openai-compatible",
        label: "xAI",
        base_url: "http://localhost:1234/v1",
        models: [{ id: "my-model" }],
      },
    });
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "second-endpoint",
          provider: "openai-compatible",
          label: "xai",
          base_url: "http://localhost:5678/v1",
          models: [{ id: "other" }],
        },
      }),
    ).rejects.toThrow(/already exists/);
    // Updating a different row onto the taken label is rejected too; keeping
    // its own label is fine.
    await call(findHandler("inference_provider_connections_create"), {
      body: {
        name: "third-endpoint",
        provider: "openai-compatible",
        label: "Local Box",
        base_url: "http://localhost:9999/v1",
        models: [{ id: "m" }],
      },
    });
    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "third-endpoint" },
        body: { label: "xAI" },
      }),
    ).rejects.toThrow(/already exists/);
    await call(findHandler("inference_provider_connections_update"), {
      pathParams: { name: "first-endpoint" },
      body: { label: "xAI" },
    });
  });

  test("catalog providers may reuse their own display name as a label", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "anthropic-personal",
          provider: "anthropic",
          label: "Anthropic",
          credential: "credential/anthropic/api_key",
        },
      }),
    );
    expect(result.label).toBe("Anthropic");
  });

  test("a label-less custom provider's name is validated as its identity", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "openai",
          provider: "openai-compatible",
          base_url: "http://localhost:1234/v1",
          models: [{ id: "my-model" }],
        },
      }),
    ).rejects.toThrow(/reserved as a provider id/);

    await call(findHandler("inference_provider_connections_create"), {
      body: {
        name: "endpoint-a",
        provider: "openai-compatible",
        label: "My Box",
        base_url: "http://localhost:1234/v1",
        models: [{ id: "my-model" }],
      },
    });
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "my box",
          provider: "openai-compatible",
          base_url: "http://localhost:5678/v1",
          models: [{ id: "other" }],
        },
      }),
    ).rejects.toThrow(/already exists/);
  });

  test("an unchanged label is not re-validated, so pre-validation rows stay editable", async () => {
    const now = Date.now();
    getDb()
      .insert(providerConnections)
      .values({
        name: "legacy-endpoint",
        provider: "openai-compatible",
        label: " Anthropic ",
        auth: JSON.stringify({ type: "none" }),
        baseUrl: "http://localhost:1234/v1",
        models: JSON.stringify([{ id: "my-model" }]),
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "legacy-endpoint" },
        body: { models: [{ id: "another-model" }] },
      }),
    );
    expect(result.label).toBe(" Anthropic ");

    // Labels compare trimmed: resending the stored label without its
    // padding is not an identity change.
    await call(findHandler("inference_provider_connections_update"), {
      pathParams: { name: "legacy-endpoint" },
      body: { label: "Anthropic", models: [{ id: "third-model" }] },
    });

    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "legacy-endpoint" },
        body: { label: "OpenAI" },
      }),
    ).rejects.toThrow(/belongs to a built-in provider/);
  });

  test("attaches a failed endpoint_check when the custom base URL is unreachable", async () => {
    // Port 1 is never listening, so the probe fails fast with a network error.
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "probe-dead-endpoint",
          provider: "openai-compatible",
          auth: { type: "none" },
          base_url: "http://127.0.0.1:1",
          models: [{ id: "my-model" }],
        },
      }),
    );
    expect(result.endpoint_check).toMatchObject({
      ok: false,
      resolved_url: "http://127.0.0.1:1/chat/completions",
    });
  });

  test("derives none auth for openai-compatible without a credential", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "derived-local-llm",
          provider: "openai-compatible",
          base_url: "http://localhost:1234/v1",
          models: [{ id: "my-model" }],
        },
      }),
    );
    expect(result.auth).toEqual({ type: "none" });
  });

  test("derives api_key auth for openai-compatible with a credential", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "derived-hosted-llm",
          provider: "openai-compatible",
          credential: "credential/hosted/key",
          base_url: "https://api.example.com/v1",
          models: [{ id: "my-model" }],
        },
      }),
    );
    expect(result.auth).toEqual({
      type: "api_key",
      credential: "credential/hosted/key",
    });
  });

  test("throws 400 on the reserved cloud connection name", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "cadet",
          provider: "openai",
          credential: "credential/openai/api_key",
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("throws 400 when auth is omitted and a keyed provider has no credential", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: { name: "derived-no-cred", provider: "anthropic" },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("throws 400 when the derived credential is not a non-empty string", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "derived-bad-cred",
          provider: "anthropic",
          credential: "",
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("throws 409 when connection name already exists", async () => {
    seedConnection({
      name: "dup-name",
      provider: "anthropic",
      auth: { type: "platform" },
    });

    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "dup-name",
          provider: "openai",
          auth: { type: "api_key", credential: "vault/openai/key" },
        },
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("throws 400 when provider is invalid", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "test",
          provider: "bogus-provider",
          auth: { type: "platform" },
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("throws 400 when auth schema is invalid (api_key without credential)", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "test",
          provider: "anthropic",
          auth: { type: "api_key" },
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("throws 400 when auth type is unknown", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "test",
          provider: "anthropic",
          auth: { type: "magic_beans" },
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("throws 400 when name is missing", async () => {
    await expect(
      call(findHandler("inference_provider_connections_create"), {
        body: { provider: "anthropic", auth: { type: "platform" } },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

// ── PATCH update ──────────────────────────────────────────────────────────────

describe("PATCH inference/provider-connections/:name (update)", () => {
  test("updates auth on existing connection", async () => {
    seedConnection({
      name: "upd-conn",
      provider: "anthropic",
      auth: { type: "platform" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "upd-conn" },
        body: { auth: { type: "api_key", credential: "vault/key" } },
      }),
    );
    expect(result.auth).toEqual({ type: "api_key", credential: "vault/key" });
    expect(result.provider).toBe("anthropic");
  });

  test("throws 404 when connection does not exist", async () => {
    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "missing" },
        body: { auth: { type: "platform" } },
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("rejects switching a real provider's connection to platform auth", async () => {
    seedConnection({
      name: "byok-openai",
      provider: "openai",
      auth: { type: "api_key", credential: "vault/openai/key" },
    });

    const err = await call(
      findHandler("inference_provider_connections_update"),
      {
        pathParams: { name: "byok-openai" },
        body: { auth: { type: "platform" } },
      },
    ).catch((e: unknown) => e);

    assert(err instanceof BadRequestError, "Expected BadRequestError");
    expect(err.message).toContain("Cadet Cloud");
  });

  // A persisted row whose provider and auth disagree stays editable: both the
  // web editor and the CLI resend the stored auth on every edit, so the guard
  // keys on an actual auth change rather than on the field being present.
  test("allows editing a legacy mismatched row when the client resends the stored auth", async () => {
    seedConnection({
      name: "legacy-managed-openai",
      provider: "openai",
      auth: { type: "platform" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "legacy-managed-openai" },
        body: { auth: { type: "platform" }, label: "Legacy" },
      }),
    );
    expect(result.label).toBe("Legacy");
    expect(result.auth).toEqual({ type: "platform" });
  });

  test("allows editing a legacy mismatched row when auth is omitted", async () => {
    seedConnection({
      name: "legacy-managed-gemini",
      provider: "gemini",
      auth: { type: "platform" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "legacy-managed-gemini" },
        body: { label: "Legacy" },
      }),
    );
    expect(result.label).toBe("Legacy");
  });

  // The guard must not trap a legacy row in its mismatched state: an auth
  // change that repairs the pairing is exactly what should be allowed.
  // The canonical subscription row owns the "chatgpt" identity: writing
  // subscription auth to it stamps the provider (the CLI login-chatgpt path
  // PATCHes auth through this route on a row the identity migration
  // deliberately skipped).
  test("stamps the chatgpt identity when subscription auth lands on the canonical row", async () => {
    seedConnection({
      name: "chatgpt-subscription",
      provider: "openai",
      auth: { type: "api_key", credential: "vault/openai/key" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "chatgpt-subscription" },
        body: {
          auth: {
            type: "oauth_subscription",
            credential: "credential/chatgpt/access_token",
          },
        },
      }),
    );
    expect(result.provider).toBe("chatgpt");
    expect(result.auth.type).toBe("oauth_subscription");
  });

  test("does not stamp the identity for non-subscription auth on that name", async () => {
    seedConnection({
      name: "chatgpt-subscription",
      provider: "openai",
      auth: { type: "api_key", credential: "vault/openai/key" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "chatgpt-subscription" },
        body: {
          auth: { type: "api_key", credential: "vault/openai/other-key" },
        },
      }),
    );
    expect(result.provider).toBe("openai");
  });

  test("allows repairing a legacy mismatched row with a valid auth change", async () => {
    seedConnection({
      name: "legacy-managed-anthropic",
      provider: "anthropic",
      auth: { type: "platform" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "legacy-managed-anthropic" },
        body: { auth: { type: "api_key", credential: "vault/anthropic/key" } },
      }),
    );
    expect(result.auth).toEqual({
      type: "api_key",
      credential: "vault/anthropic/key",
    });
  });

  test("throws 400 when auth schema is invalid", async () => {
    seedConnection({
      name: "bad-auth",
      provider: "openai",
      auth: { type: "platform" },
    });

    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "bad-auth" },
        body: { auth: { type: "api_key" } }, // missing credential
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("keeps stored auth when both auth and credential are omitted", async () => {
    seedConnection({
      name: "label-only",
      provider: "openai",
      auth: { type: "oauth_subscription", credential: "vault/chatgpt/token" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "label-only" },
        body: { label: "Renamed" },
      }),
    );
    expect(result.auth).toEqual({
      type: "oauth_subscription",
      credential: "vault/chatgpt/token",
    });
    expect(result.label).toBe("Renamed");
  });

  test("throws 400 on credential-only PATCH of an oauth_subscription connection", async () => {
    seedConnection({
      name: "chatgpt-subscription",
      provider: "openai",
      auth: { type: "oauth_subscription", credential: "vault/chatgpt/token" },
    });

    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "chatgpt-subscription" },
        body: { credential: "vault/other" },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("rotates to derived api_key auth when only credential is passed", async () => {
    seedConnection({
      name: "rotate-cred",
      provider: "anthropic",
      auth: { type: "api_key", credential: "vault/old" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "rotate-cred" },
        body: { credential: "vault/new" },
      }),
    );
    expect(result.auth).toEqual({ type: "api_key", credential: "vault/new" });
  });
});

// ── DELETE ────────────────────────────────────────────────────────────────────

describe("DELETE inference/provider-connections/:name (delete)", () => {
  test("deletes an unreferenced connection", async () => {
    seedConnection({
      name: "del-me",
      provider: "gemini",
      auth: { type: "platform" },
    });

    const result = deletedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "del-me" },
      }),
    );
    expect(result.ok).toBe(true);

    // Verify it's gone
    await expect(
      call(findHandler("inference_provider_connections_get"), {
        pathParams: { name: "del-me" },
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("throws 404 when connection does not exist", async () => {
    await expect(
      call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "no-such-conn" },
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("throws 409 when a profile references the connection", async () => {
    seedConnection({
      name: "ref-conn",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    setConfig("llm", {
      profiles: {
        "my-profile": {
          provider_connection: "ref-conn",
          model: "claude-opus-4-7",
        },
      },
    });

    const err = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "ref-conn" } },
    ).catch((e: unknown) => e);
    assert(err instanceof ConflictError, "Expected ConflictError");
    expect(err.message).toContain("ref-conn");
    expect(err.message).toContain("my-profile");
  });

  test("throws 404 (not 409) when a profile references a missing connection", async () => {
    // Stale ref in config: a profile points at a connection that was
    // already deleted. Delete on the dangling name must return 404 so
    // callers can distinguish stale config from active conflicts.
    setConfig("llm", {
      profiles: { "ghost-prof": { provider_connection: "ghost-conn" } },
    });

    await expect(
      call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "ghost-conn" },
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("throws 409 naming every referencing profile", async () => {
    seedConnection({
      name: "shared-conn",
      provider: "anthropic",
      auth: { type: "none" },
    });
    setConfig("llm", {
      profiles: {
        "prof-a": { provider_connection: "shared-conn" },
        "prof-b": { provider_connection: "shared-conn" },
      },
    });

    const err = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "shared-conn" } },
    ).catch((e: unknown) => e);
    assert(err instanceof ConflictError, "Expected ConflictError");
    expect(err.message).toContain("prof-a");
    expect(err.message).toContain("prof-b");
  });
});

// ── llm.default guard ─────────────────────────────────────────────────

describe("DELETE guards the llm.default pin reference", () => {
  test("throws 409 deleting the default's resolved connection (convention name)", async () => {
    seedConnection({
      name: "anthropic-personal",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    setConfig("llm", { default: { provider: "anthropic" } });

    const err = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "anthropic-personal" } },
    ).catch((e: unknown) => e);

    assert(err instanceof ConflictError, "Expected ConflictError");
    expect(err.message).toContain("llm.default");
    expect(err.details).toEqual({
      referencedBy: ["llm.default"],
    });
  });

  test("throws 409 deleting the default's explicit connectionName", async () => {
    seedConnection({
      name: "my-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    setConfig("llm", {
      default: { provider: "openai", provider_connection: "my-conn" },
    });

    await expect(
      call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "my-conn" },
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("throws 409 deleting the last connection for the default provider when the convention name is dangling", async () => {
    // dp resolves to "anthropic-personal", which has no matching row — but
    // "anthropic-work" is the only connection for that provider, so deleting
    // it would strand the default with zero usable connections.
    seedConnection({
      name: "anthropic-work",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    setConfig("llm", { default: { provider: "anthropic" } });

    const err = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "anthropic-work" } },
    ).catch((e: unknown) => e);

    assert(err instanceof ConflictError, "Expected ConflictError");
    expect(err.details).toEqual({
      referencedBy: ["llm.default"],
    });
  });

  test("succeeds deleting an unrelated last same-provider connection when the default pins an explicit connectionName", async () => {
    // The explicit pin is what the default references; "anthropic-work" is
    // unrelated even though it is the only anthropic row.
    seedConnection({
      name: "anthropic-work",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    setConfig("llm", {
      default: {
        provider: "anthropic",
        provider_connection: "anthropic-personal",
      },
    });

    const result = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "anthropic-work" } },
    );
    expect(result).toEqual({ ok: true });
  });

  test("throws 409 deleting the last visible connection when a hidden legacy row shares the provider", async () => {
    // "anthropic-managed" is filtered from the list route and must not count
    // as a remaining connection for the default provider.
    seedConnection({
      name: "anthropic-work",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    seedConnection({
      name: "anthropic-managed",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    setConfig("llm", { default: { provider: "anthropic" } });

    const err = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "anthropic-work" } },
    ).catch((e: unknown) => e);

    assert(err instanceof ConflictError, "Expected ConflictError");
    expect(err.details).toEqual({
      referencedBy: ["llm.default"],
    });
  });

  test("succeeds deleting a non-last connection for the default provider", async () => {
    seedConnection({
      name: "anthropic-personal",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    seedConnection({
      name: "anthropic-other",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    setConfig("llm", { default: { provider: "anthropic" } });

    const result = deletedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "anthropic-other" },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("succeeds deleting a connection for a non-default provider", async () => {
    seedConnection({
      name: "openai-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    setConfig("llm", { default: { provider: "anthropic" } });

    const result = deletedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "openai-conn" },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("succeeds deleting another provider's connection when the default provider has zero connections", async () => {
    seedConnection({
      name: "openai-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    // No "anthropic" rows exist at all — an already-dangling default is a
    // legal state; the guard must no-op rather than crash on an empty list.
    setConfig("llm", { default: { provider: "anthropic" } });

    const result = deletedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "openai-conn" },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("succeeds when the default provider blob is absent", async () => {
    seedConnection({
      name: "some-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    setConfig("llm", {});

    const result = deletedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "some-conn" },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("succeeds when the blob's provider has no matrix column (clamped to null)", async () => {
    seedConnection({
      name: "some-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    // A provider the matrix cannot implement stays on disk (the blob is a
    // partial fragment) but the guard's read clamps it to null — the same
    // verdict the loader's leaf-recovery produces for a fully malformed
    // provider leaf (covered by the loader tests).
    const parsed = LLMSchema.parse({
      default: { provider: "openai-compatible" },
    });
    setConfig("llm", parsed);

    const result = deletedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "some-conn" },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("managed-connection rejection still takes precedence over the default-provider guard", async () => {
    seedConnection({
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
    });
    setConfig("llm", { default: { provider: "cadet" } });

    const err = await call(
      findHandler("inference_provider_connections_delete"),
      { pathParams: { name: "cadet" } },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestError);
  });
});

// ── label fields ─────────────────────────────────────────────────────────────

describe("POST with label", () => {
  test("creates connection with label, echoed in response", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "labeled-conn",
          provider: "anthropic",
          auth: { type: "api_key", credential: "vault/anthropic/key" },
          label: "My Anthropic",
        },
      }),
    );
    expect(result.name).toBe("labeled-conn");
    expect(result.label).toBe("My Anthropic");
  });

  test("creates connection without label — label is null in response", async () => {
    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_create"), {
        body: {
          name: "no-label-conn",
          provider: "openai",
          auth: { type: "api_key", credential: "vault/openai/key" },
        },
      }),
    );
    expect(result.label).toBeNull();
  });
});

describe("PATCH with label", () => {
  test("updates label to a string", async () => {
    seedConnection({
      name: "set-label",
      provider: "cadet",
      auth: { type: "platform" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "set-label" },
        body: { auth: { type: "platform" }, label: "My OpenAI" },
      }),
    );
    expect(result.label).toBe("My OpenAI");
  });

  test("clears label by setting it to null", async () => {
    seedConnection({
      name: "clear-label",
      provider: "cadet",
      auth: { type: "platform" },
    });
    // First set a label.
    await call(findHandler("inference_provider_connections_update"), {
      pathParams: { name: "clear-label" },
      body: { auth: { type: "platform" }, label: "Old Label" },
    });

    const result = savedConnectionSchema.parse(
      await call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "clear-label" },
        body: { auth: { type: "platform" }, label: null },
      }),
    );
    expect(result.label).toBeNull();
  });

  test("rejects label: empty string with 400", async () => {
    seedConnection({
      name: "reject-empty",
      provider: "cadet",
      auth: { type: "platform" },
    });

    await expect(
      call(findHandler("inference_provider_connections_update"), {
        pathParams: { name: "reject-empty" },
        body: { auth: { type: "platform" }, label: "" },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

// ── Managed-connection write protection ──────────────────────────────────────

describe("Cloud connection write protection", () => {
  const MANAGED_NAMES = ["cadet"] as const;

  describe("DELETE", () => {
    for (const name of MANAGED_NAMES) {
      test(`rejects DELETE on ${name} with 400`, async () => {
        seedConnection({
          name,
          provider: name.replace("-managed", ""),
          auth: { type: "platform" },
        });

        const err = await call(
          findHandler("inference_provider_connections_delete"),
          { pathParams: { name } },
        ).catch((e: unknown) => e);

        assert(err instanceof BadRequestError, "Expected BadRequestError");
        expect(err.message).toContain(name);
        expect(err.message).toContain("Cadet Cloud");
      });
    }

    test("managed protection short-circuits before reference checks", async () => {
      // Even though a profile references the cloud connection, the error
      // should be the cloud-protection 400, not the references-409.
      seedConnection({
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });
      setConfig("llm", {
        profiles: {
          balanced: { provider_connection: "cadet" },
        },
      });

      const err = await call(
        findHandler("inference_provider_connections_delete"),
        { pathParams: { name: "cadet" } },
      ).catch((e: unknown) => e);

      assert(err instanceof BadRequestError, "Expected BadRequestError");
      expect(err.message).toContain("Cadet Cloud");
    });

    test("a user-owned row claiming the cloud name stays deletable", async () => {
      // Boot seeding refuses to overwrite it and managed routing ignores it,
      // so deleting is the only way to restore the canonical row. The cadet
      // default resolves to this same name, and that guard must not block the
      // delete either: the next boot re-seeds the row it points at.
      seedConnection({
        name: "cadet",
        provider: "openai",
        auth: { type: "api_key", credential: "credential/openai/api_key" },
      });
      setConfig("llm", { default: { provider: "cadet" } });

      await call(findHandler("inference_provider_connections_delete"), {
        pathParams: { name: "cadet" },
      });

      const remaining = connectionListSchema.parse(
        await call(findHandler("inference_provider_connections_list"), {}),
      );
      expect(remaining.connections).toHaveLength(0);
    });
  });

  describe("PATCH auth", () => {
    for (const name of MANAGED_NAMES) {
      test(`rejects auth change on ${name} from platform to api_key with 400`, async () => {
        seedConnection({
          name,
          provider: name.replace("-managed", ""),
          auth: { type: "platform" },
        });

        const err = await call(
          findHandler("inference_provider_connections_update"),
          {
            pathParams: { name },
            body: { auth: { type: "api_key", credential: "ref/my-key" } },
          },
        ).catch((e: unknown) => e);

        assert(err instanceof BadRequestError, "Expected BadRequestError");
        expect(err.message).toContain(name);
        expect(err.message).toContain("cloud-authenticated");
      });

      test(`rejects auth change on ${name} from platform to none with 400`, async () => {
        seedConnection({
          name,
          provider: name.replace("-managed", ""),
          auth: { type: "platform" },
        });

        const err = await call(
          findHandler("inference_provider_connections_update"),
          {
            pathParams: { name },
            body: { auth: { type: "none" } },
          },
        ).catch((e: unknown) => e);

        assert(err instanceof BadRequestError, "Expected BadRequestError");
        expect(err.message).toContain(name);
      });
    }

    test("allows PATCH with auth still set to platform (no-op auth change)", async () => {
      seedConnection({
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });

      const result = savedConnectionSchema.parse(
        await call(findHandler("inference_provider_connections_update"), {
          pathParams: { name: "cadet" },
          body: {
            auth: { type: "platform" },
            label: "Cadet Cloud Anthropic",
          },
        }),
      );
      expect(result.label).toBe("Cadet Cloud Anthropic");
    });
  });

  describe("PATCH label (allowed)", () => {
    test("allows relabeling a cloud connection", async () => {
      seedConnection({
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });

      const result = savedConnectionSchema.parse(
        await call(findHandler("inference_provider_connections_update"), {
          pathParams: { name: "cadet" },
          body: { auth: { type: "platform" }, label: "Custom Label" },
        }),
      );
      expect(result.label).toBe("Custom Label");
    });
  });
});

// ── isManaged response flag ───────────────────────────────────────────────────

describe("isManaged flag on connection responses", () => {
  const MANAGED_NAMES = ["cadet"] as const;

  describe("GET list", () => {
    test("returns isManaged: true for canonical names and false for user-created rows", async () => {
      for (const name of MANAGED_NAMES) {
        seedConnection({
          name,
          provider: name.replace("-managed", ""),
          auth: { type: "platform" },
        });
      }
      seedConnection({
        name: "my-custom-anthropic",
        provider: "anthropic",
        auth: { type: "api_key", credential: "ref/k" },
      });

      const result = connectionListSchema.parse(
        await call(findHandler("inference_provider_connections_list"), {}),
      );

      const byName = Object.fromEntries(
        result.connections.map((c) => [c.name, c.isManaged]),
      );
      expect(byName["cadet"]).toBe(true);
      expect(byName["my-custom-anthropic"]).toBe(false);
    });

    test("hides orphaned legacy *-managed rows from the list", async () => {
      // Existing installs (and fresh installs via migration 243) may still
      // carry the pre-consolidation rows until a follow-up migration deletes
      // them; they must not surface in the UI alongside `cadet`.
      for (const name of [
        "anthropic-managed",
        "openai-managed",
        "gemini-managed",
        "fireworks-managed",
        "together-managed",
      ]) {
        seedConnection({
          name,
          provider: name.replace("-managed", ""),
          auth: { type: "platform" },
        });
      }
      seedConnection({
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });
      seedConnection({
        name: "my-openai",
        provider: "openai",
        auth: { type: "api_key", credential: "ref/k" },
      });

      const result = connectionListSchema.parse(
        await call(findHandler("inference_provider_connections_list"), {}),
      );
      const names = result.connections.map((c) => c.name);

      expect(names).toContain("cadet");
      expect(names).toContain("my-openai");
      for (const legacy of [
        "anthropic-managed",
        "openai-managed",
        "gemini-managed",
        "fireworks-managed",
        "together-managed",
      ]) {
        expect(names).not.toContain(legacy);
      }
    });
  });

  describe("GET single", () => {
    test("returns isManaged: true for a cloud name", async () => {
      seedConnection({
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });

      const result = connectionSchema.parse(
        await call(findHandler("inference_provider_connections_get"), {
          pathParams: { name: "cadet" },
        }),
      );

      expect(result.isManaged).toBe(true);
    });

    test("returns isManaged: false for a user-owned row claiming a cloud name", async () => {
      // Clients gate edit and delete on this flag, so a claiming row must
      // report as the ordinary connection it is or the collision cannot be
      // cleared from the UI.
      seedConnection({
        name: "cadet",
        provider: "openai",
        auth: { type: "api_key", credential: "credential/openai/api_key" },
      });

      const result = connectionSchema.parse(
        await call(findHandler("inference_provider_connections_get"), {
          pathParams: { name: "cadet" },
        }),
      );

      expect(result.isManaged).toBe(false);
    });

    test("returns isManaged: false for a user-created name", async () => {
      seedConnection({
        name: "my-openai",
        provider: "openai",
        auth: { type: "api_key", credential: "ref/k" },
      });

      const result = connectionSchema.parse(
        await call(findHandler("inference_provider_connections_get"), {
          pathParams: { name: "my-openai" },
        }),
      );

      expect(result.isManaged).toBe(false);
    });
  });

  describe("POST create", () => {
    test("returns isManaged: false on a freshly-created user connection", async () => {
      const result = savedConnectionSchema.parse(
        await call(findHandler("inference_provider_connections_create"), {
          body: {
            name: "my-new-anthropic",
            provider: "anthropic",
            auth: { type: "api_key", credential: "ref/k" },
          },
        }),
      );

      expect(result.isManaged).toBe(false);
    });
  });

  describe("PATCH update", () => {
    test("returns isManaged: true after relabeling a cloud connection", async () => {
      seedConnection({
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });

      const result = savedConnectionSchema.parse(
        await call(findHandler("inference_provider_connections_update"), {
          pathParams: { name: "cadet" },
          body: { auth: { type: "platform" }, label: "Cadet Anthropic" },
        }),
      );

      expect(result.isManaged).toBe(true);
    });

    test("returns isManaged: false after updating a user connection", async () => {
      seedConnection({
        name: "my-openai",
        provider: "openai",
        auth: { type: "api_key", credential: "ref/k" },
      });

      const result = savedConnectionSchema.parse(
        await call(findHandler("inference_provider_connections_update"), {
          pathParams: { name: "my-openai" },
          body: { auth: { type: "api_key", credential: "ref/k2" } },
        }),
      );

      expect(result.isManaged).toBe(false);
    });
  });
});

// ── Auth / route-policy wiring ────────────────────────────────────────────────

describe("Route policy declarations", () => {
  test("GET list has settings.read policy", () => {
    const route = findRoute("inference_provider_connections_list");
    expect(route.policy).not.toBeNull();
    expect(route.policy!.requiredScopes).toContain("settings.read");
  });

  test("POST create has settings.write policy", () => {
    const route = findRoute("inference_provider_connections_create");
    expect(route.policy).not.toBeNull();
    expect(route.policy!.requiredScopes).toContain("settings.write");
  });

  test("GET single has settings.read policy", () => {
    const route = findRoute("inference_provider_connections_get");
    expect(route.policy).not.toBeNull();
    expect(route.policy!.requiredScopes).toContain("settings.read");
  });

  test("PATCH update has settings.write policy", () => {
    const route = findRoute("inference_provider_connections_update");
    expect(route.policy).not.toBeNull();
    expect(route.policy!.requiredScopes).toContain("settings.write");
  });

  test("DELETE has settings.write policy", () => {
    const route = findRoute("inference_provider_connections_delete");
    expect(route.policy).not.toBeNull();
    expect(route.policy!.requiredScopes).toContain("settings.write");
  });
});

// ── DB bootstrap ──────────────────────────────────────────────────────────────

await initializeDb();

// ── Helpers ───────────────────────────────────────────────────────────────────

function findHandler__m1(operationId: string): RouteDefinition["handler"] {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

function clearConnections__m2(): void {
  getDb().delete(providerConnections).run();
}

function normalizeTimestamps<
  T extends { createdAt?: unknown; updatedAt?: unknown },
>(obj: T): Omit<T, "createdAt" | "updatedAt"> {
  const { createdAt: _c, updatedAt: _u, ...rest } = obj;
  return rest;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  clearConnections__m2();
});

describe("CLI vs HTTP route parity", () => {
  test("api_key connection: CLI createConnection and HTTP POST produce identical DB rows", async () => {
    const payload = {
      name: "parity-anthropic",
      provider: "anthropic" as const,
      auth: { type: "api_key" as const, credential: "vault/anthropic/key" },
    };

    // ── CLI path ──────────────────────────────────────────────────────────────
    const cliResult = createConnection(getDb(), payload);
    expect(cliResult.ok).toBe(true);
    if (!cliResult.ok) {
      throw new Error("CLI create failed");
    }
    const cliRow = getConnection(getDb(), payload.name);
    expect(cliRow).not.toBeNull();

    // Clean up CLI row before HTTP create so names don't collide.
    clearConnections__m2();

    // ── HTTP route path ───────────────────────────────────────────────────────
    const httpResult = z
      .looseObject({
        name: z.string(),
        provider: z.string(),
        auth: z.object({}).passthrough(),
      })
      .parse(
        await findHandler__m1("inference_provider_connections_create")({
          body: {
            name: payload.name,
            provider: payload.provider,
            auth: payload.auth,
          },
        }),
      );

    expect(httpResult.name).toBe(payload.name);
    const httpRow = getConnection(getDb(), payload.name);
    expect(httpRow).not.toBeNull();

    // ── Compare ───────────────────────────────────────────────────────────────
    // Both rows should have identical non-timestamp fields.
    expect(normalizeTimestamps(httpRow!)).toEqual(normalizeTimestamps(cliRow!));
  });

  test("platform connection: CLI createConnection and HTTP POST produce identical DB rows", async () => {
    const payload = {
      name: "parity-cadet-cloud",
      provider: "cadet" as const,
      auth: { type: "platform" as const },
    };

    const cliResult = createConnection(getDb(), payload);
    expect(cliResult.ok).toBe(true);
    if (!cliResult.ok) {
      throw new Error("CLI create failed");
    }
    const cliRow = getConnection(getDb(), payload.name);

    clearConnections__m2();

    await findHandler__m1("inference_provider_connections_create")({
      body: {
        name: payload.name,
        provider: payload.provider,
        auth: payload.auth,
      },
    });
    const httpRow = getConnection(getDb(), payload.name);

    expect(normalizeTimestamps(httpRow!)).toEqual(normalizeTimestamps(cliRow!));
  });

  test("none auth connection: CLI createConnection and HTTP POST produce identical DB rows", async () => {
    const payload = {
      name: "parity-ollama",
      provider: "ollama" as const,
      auth: { type: "none" as const },
    };

    const cliResult = createConnection(getDb(), payload);
    expect(cliResult.ok).toBe(true);
    if (!cliResult.ok) {
      throw new Error("CLI create failed");
    }
    const cliRow = getConnection(getDb(), payload.name);

    clearConnections__m2();

    await findHandler__m1("inference_provider_connections_create")({
      body: {
        name: payload.name,
        provider: payload.provider,
        auth: payload.auth,
      },
    });
    const httpRow = getConnection(getDb(), payload.name);

    expect(normalizeTimestamps(httpRow!)).toEqual(normalizeTimestamps(cliRow!));
  });
});
