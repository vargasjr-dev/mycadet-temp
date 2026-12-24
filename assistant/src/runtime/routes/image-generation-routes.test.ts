import { beforeEach, describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { credentialKey } from "../../security/credential-key.js";
import { BadRequestError } from "./errors.js";

const { ROUTES } = await import("./image-generation-routes.js");
const route = ROUTES[0];

beforeEach(() => {
  useMemorySecureKeys({ [credentialKey("openrouter", "api_key")]: "test-key" });
  mockHttp().on("openrouter.ai/api/v1/images", () =>
    Response.json({ data: [{ b64_json: "cG5n" }] }),
  );
  setConfig("services", {
    "image-generation": {
      provider: "openrouter",
      model: "google/gemini-3.1-flash-image-preview",
    },
  });
});

describe("image-generation generate route", () => {
  test("mentions OpenRouter in the route description", () => {
    expect(route.description).toContain("OpenRouter");
  });

  test("accepts an arbitrary OpenRouter slug", async () => {
    const result = await route.handler({
      body: {
        prompt: "a nebula",
        model: "black-forest-labs/flux",
      },
    });

    expect(jsonObjectSchema.parse(mockHttp().lastCall()?.body).model).toBe(
      "black-forest-labs/flux",
    );
    expect(result).toMatchObject({
      resolvedModel: "black-forest-labs/flux",
    });
  });

  test("qualifies a built-in alias for OpenRouter", async () => {
    await route.handler({
      body: { prompt: "a robot", model: "fast" },
    });

    expect(jsonObjectSchema.parse(mockHttp().lastCall()?.body).model).toBe(
      "google/gemini-3.1-flash-image-preview",
    );
  });

  test("rejects an unknown model when the provider is not OpenRouter", async () => {
    setConfig("services", {
      "image-generation": {
        provider: "gemini",
        model: "gemini-3.1-flash-image-preview",
      },
    });

    await expect(
      route.handler({
        body: { prompt: "a cat", model: "black-forest-labs/flux" },
      }),
    ).rejects.toThrow(BadRequestError);
    expect(mockHttp().callCount()).toBe(0);
  });
});
