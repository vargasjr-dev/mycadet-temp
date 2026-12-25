import { beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { credentialKey } from "../../security/credential-key.js";
const key = credentialKey("elevenlabs", "api_key");
const keys = useMemorySecureKeys();
const endpoint = "/text-to-speech/test-voice";
let failure: string | undefined;
import { z } from "zod";

import { RouteError } from "./errors.js";
import { formatTtsFailureMessage, ROUTES } from "./tts-routes.js";
import type { RouteHandlerArgs } from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getRoute(endpoint: string) {
  const route = ROUTES.find((r) => r.endpoint === endpoint);
  if (!route) {
    throw new Error(`Route ${endpoint} not found`);
  }
  return route;
}

function makeSynthesizeArgs(body: Record<string, unknown>): RouteHandlerArgs {
  return { body, headers: {} };
}

async function expectRouteError(
  fn: () => unknown,
  statusCode: number,
  code?: string,
) {
  try {
    await fn();
    throw new Error("Expected RouteError to be thrown");
  } catch (err) {
    if (!(err instanceof RouteError)) {
      throw err;
    }
    const re = err;
    expect(re.statusCode).toBe(statusCode);
    if (code) {
      expect(re.code).toBe(code);
    }
    return re;
  }
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  setConfig("services", {
    tts: {
      provider: "elevenlabs",
      providers: { elevenlabs: { voiceId: "test-voice" } },
    },
  });
  keys[key] = "test";
  failure = undefined;
  mockHttp().on(endpoint, () =>
    failure
      ? Response.json(
          { detail: { status: "voice_not_found", message: failure } },
          { status: 400 },
        )
      : new Response("fake-audio", {
          headers: { "Content-Type": "audio/mpeg" },
        }),
  );
});

// ---------------------------------------------------------------------------
// Tests — route inventory
// ---------------------------------------------------------------------------

describe("tts-routes", () => {
  test("exports route definitions for tts/providers, tts/synthesize, and tts/synthesize-cli", () => {
    expect(ROUTES).toHaveLength(3);

    const providers = getRoute("tts/providers");
    expect(providers.method).toBe("GET");
    expect(providers.policy?.requiredScopes).toContain("settings.read");

    const synthesize = getRoute("tts/synthesize");
    expect(synthesize.method).toBe("POST");
    expect(synthesize.policy?.requiredScopes).toContain("chat.read");

    const synthesizeCli = getRoute("tts/synthesize-cli");
    expect(synthesizeCli.method).toBe("POST");
    expect(synthesizeCli.policy?.requiredScopes).toContain("chat.read");
  });
});

// ---------------------------------------------------------------------------
// Tests — formatTtsFailureMessage
// ---------------------------------------------------------------------------

describe("formatTtsFailureMessage", () => {
  test("returns the base message when given a non-Error value", () => {
    expect(formatTtsFailureMessage(undefined)).toBe("TTS synthesis failed");
    expect(formatTtsFailureMessage(null)).toBe("TTS synthesis failed");
    expect(formatTtsFailureMessage("oops")).toBe("TTS synthesis failed");
  });

  test("returns the base message when the error has no message text", () => {
    const err = new Error("");
    expect(formatTtsFailureMessage(err)).toBe("TTS synthesis failed");
  });

  test("prefixes raw provider error messages with the base", () => {
    const err = new Error("Voice not found");
    expect(formatTtsFailureMessage(err)).toBe(
      "TTS synthesis failed: Voice not found",
    );
  });

  test("passes pre-prefixed messages through verbatim (no double-prefix)", () => {
    const err = new Error(
      "TTS synthesis failed (provider: elevenlabs): Free users cannot use library voices via the API.",
    );
    expect(formatTtsFailureMessage(err)).toBe(
      "TTS synthesis failed (provider: elevenlabs): Free users cannot use library voices via the API.",
    );
  });

  test("trims surrounding whitespace from messages", () => {
    const err = new Error("   Quota exceeded   ");
    expect(formatTtsFailureMessage(err)).toBe(
      "TTS synthesis failed: Quota exceeded",
    );
  });
});

// ---------------------------------------------------------------------------
// Tests — tts/synthesize
// ---------------------------------------------------------------------------

describe("tts/synthesize", () => {
  test("throws 400 when text is missing", async () => {
    const { handler } = getRoute("tts/synthesize");
    await expectRouteError(
      () => handler(makeSynthesizeArgs({})),
      400,
      "BAD_REQUEST",
    );
  });

  test("throws 400 when text is not a string", async () => {
    const { handler } = getRoute("tts/synthesize");
    await expectRouteError(
      () => handler(makeSynthesizeArgs({ text: 42 })),
      400,
      "BAD_REQUEST",
    );
  });

  test("throws 400 when text is empty after sanitization", async () => {
    const { handler } = getRoute("tts/synthesize");
    const err = await expectRouteError(
      () => handler(makeSynthesizeArgs({ text: "   " })),
      400,
      "BAD_REQUEST",
    );
    expect(err.message).toContain("no speakable content");
  });

  test("returns Uint8Array with synthesized audio", async () => {
    const { handler } = getRoute("tts/synthesize");
    const result = await handler(makeSynthesizeArgs({ text: "Say this" }));

    expect(result).toBeInstanceOf(Uint8Array);
    expect(
      mockHttp()
        .calls()
        .find((c) => c.url.includes(endpoint))?.body,
    ).toMatchObject({ text: "Say this" });
    expect(Buffer.from(z.instanceof(Uint8Array).parse(result)).toString()).toBe(
      "fake-audio",
    );
  });

  test("accepts optional context and conversationId", async () => {
    const { handler } = getRoute("tts/synthesize");
    const result = await handler(
      makeSynthesizeArgs({
        text: "Hello",
        context: "voice-mode",
        conversationId: "conv-789",
      }),
    );

    expect(result).toBeInstanceOf(Uint8Array);
  });

  test("returns a gateway error when the configured voice has no API key", async () => {
    delete keys[key];

    const { handler } = getRoute("tts/synthesize");
    await expectRouteError(
      () => handler(makeSynthesizeArgs({ text: "Say this" })),
      502,
      "BAD_GATEWAY",
    );
  });

  test("throws 502 when synthesis fails with generic error", async () => {
    failure = "upstream failure";

    const { handler } = getRoute("tts/synthesize");
    await expectRouteError(
      () => handler(makeSynthesizeArgs({ text: "Say this" })),
      502,
      "BAD_GATEWAY",
    );
  });

  test("propagates the underlying error message into the 502 response", async () => {
    // Mimics what `synthesize-text.ts` re-throws when an ElevenLabs adapter
    // raises ELEVENLABS_TTS_HTTP_ERROR with a parsed upstream message.
    failure =
      "Free users cannot use library voices via the API. Please upgrade your subscription to use this voice.";

    const { handler } = getRoute("tts/synthesize");
    const err = await expectRouteError(
      () => handler(makeSynthesizeArgs({ text: "Say this" })),
      502,
      "BAD_GATEWAY",
    );
    expect(err.message).toContain("Free users cannot use library voices");
    expect(err.message).toContain("Please upgrade your subscription");
    // No double-prefix — message stays as the inner self-describing form.
    expect(err.message.startsWith("TTS synthesis failed")).toBe(true);
    expect(
      err.message.startsWith("TTS synthesis failed: TTS synthesis failed"),
    ).toBe(false);
  });

  test("responseHeaders resolves Content-Type from config", () => {
    const route = getRoute("tts/synthesize");
    expect(route.responseHeaders).toBeDefined();
    const headers =
      typeof route.responseHeaders === "function"
        ? route.responseHeaders({ headers: {} })
        : route.responseHeaders!;
    expect(headers["Content-Type"]).toBe("audio/mpeg");
  });
});
