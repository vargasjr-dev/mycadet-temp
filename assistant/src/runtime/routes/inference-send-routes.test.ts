import { describe, expect, test } from "bun:test";

import { useAnthropicRequests } from "../../__tests__/helpers/anthropic-requests.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
const serve = useAnthropicRequests("inference");
const { ROUTES } = await import("./inference-send-routes.js");
const { BadRequestError, UpstreamProviderError } = await import("./errors.js");
function inferenceSendHandler() {
  const route = ROUTES.find((r) => r.operationId === "inference_send");
  if (!route) {
    throw new Error("inference_send route not registered");
  }
  return route.handler;
}

describe("inference_send evidence", () => {
  test("reports the requested profile’s endpoint on success and the upstream body on failure", async () => {
    const raw =
      '{"error":{"type":"not_found_error","message":"missing model"}}';
    let request: unknown;
    serve(({ body }) => {
      if (request) {
        return new Response(raw, {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      request = body;
      return [{ type: "text", text: "hello" }];
    });
    setConfig("llm", {
      profiles: {
        probe: {
          source: "user",
          provider: "anthropic",
          provider_connection: "test-anthropic",
          model: "claude-sonnet-4-6",
        },
      },
    });
    const result = await inferenceSendHandler()({
      body: { message: "hi", profile: "probe" },
    });
    expect(request).toMatchObject({ model: "claude-sonnet-4-6" });
    expect(result).toMatchObject({
      response: "hello",
      evidence: {
        connection_name: "test-anthropic",
        resolved_endpoint: "https://api.anthropic.com",
      },
    });
    const error = await Promise.resolve(
      inferenceSendHandler()({ body: { message: "hi", profile: "probe" } }),
    ).then(
      () => new Error("expected the request to fail"),
      (err: unknown) => err,
    );

    // THEN the failure carries the evidence needed to diagnose it
    expect(error).toBeInstanceOf(UpstreamProviderError);
    expect(error).toHaveProperty(
      "details",
      expect.objectContaining({
        error_stack_head: expect.any(String),
        evidence: {
          connection_name: "test-anthropic",
          resolved_url: expect.stringContaining(
            "api.anthropic.com/v1/messages",
          ),
          model_id: "claude-sonnet-4-6",
          http_status: 404,
          upstream_error_body: raw,
          upstream_error_body_state: "captured",
          upstream_error_body_bytes: raw.length,
        },
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Existence in `llm.profiles` is weaker than usability: the resolver also
// requires the entry to be enabled and to carry its own provider + model, and
// silently falls through to this call site's `cost-optimized` default when it
// does not. The route must reject rather than answer from that other model.
// ---------------------------------------------------------------------------

describe("inference_send profile usability", () => {
  const hermes = {
    provider: "openrouter",
    model: "nousresearch/hermes-3-llama-3.1-405b",
    source: "user",
  };

  function rejection(entry: Record<string, unknown>): Promise<Error> {
    setConfig("llm", { profiles: { "hermes-405b": entry } });
    return Promise.resolve(
      inferenceSendHandler()({
        body: { message: "hi", profile: "hermes-405b" },
      }),
    ).then(
      () => new Error("expected the request to be rejected"),
      (err: Error) => err,
    );
  }

  test("rejects a disabled profile instead of running the cloud default", async () => {
    const err = await rejection({ ...hermes, status: "disabled" });
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toContain("disabled");
    // The fallback named in the message is the chain's balanced anchor, not a
    // per-call-site default.
    expect(err.message).toContain("balanced");
  });

  test("rejects a profile that lost its provider", async () => {
    const err = await rejection({ model: hermes.model, source: "user" });
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toContain("incomplete");
  });
});
