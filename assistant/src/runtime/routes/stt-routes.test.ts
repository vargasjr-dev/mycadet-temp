import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { credentialKey } from "../../security/credential-key.js";
const keys = useMemorySecureKeyMap();
function provider(id: string) {
  setConfig("services", { stt: { provider: id } });
}
let status = 200;
let timeout = false;
let dir: string;
let previous: string | undefined;
import { RouteError } from "./errors.js";
import { ROUTES } from "./stt-routes.js";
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

function makeArgs(body: Record<string, unknown>): RouteHandlerArgs {
  return {
    body,
    headers: {},
  };
}

/** Encode a string to base64 to simulate valid audio data. */
function toBase64(data: string): string {
  return Buffer.from(data).toString("base64");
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
  previous = process.env.PATH;
  dir = mkdtempSync(join(tmpdir(), "test-audio-"));
  process.env.PATH = dir + ":" + previous;
  writeFileSync(
    join(dir, "ffmpeg"),
    '#!/bin/sh\nfor last do :; done\necho audio > "$last"\n',
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "ffprobe"), "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
  keys.clear();
  for (const name of ["openai", "gemini", "google"]) {
    keys.set(credentialKey(name, "api_key"), "test-key");
  }
  provider("openai-whisper");
  status = 200;
  timeout = false;
  mockHttp().on(/openai.com|googleapis.com/, () => {
    if (timeout) {
      throw new DOMException("The operation was aborted", "AbortError");
    }
    return Response.json(
      status === 200
        ? { text: "hello world" }
        : {
            error: {
              code: status,
              message: status === 400 ? "Unsupported audio format" : "denied",
            },
          },
      { status },
    );
  });
});
afterEach(() => {
  if (previous === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = previous;
  }
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("stt-routes", () => {
  // -- Route metadata -------------------------------------------------------

  test("exports route definitions for stt/providers and stt/transcribe", () => {
    expect(ROUTES).toHaveLength(3);

    const providers = getRoute("stt/providers");
    expect(providers.method).toBe("GET");
    expect(providers.policy?.requiredScopes).toContain("settings.read");

    const transcribe = getRoute("stt/transcribe");
    expect(transcribe.method).toBe("POST");
    expect(transcribe.policy?.requiredScopes).toContain("chat.write");

    const transcribeFile = getRoute("stt/transcribe-file");
    expect(transcribeFile.method).toBe("POST");
    expect(transcribeFile.policy?.requiredScopes).toContain("chat.write");
  });

  // -- Providers list -------------------------------------------------------

  test("providers list includes each provider's languageSelection", async () => {
    const { handler } = getRoute("stt/providers");
    const result = z
      .looseObject({
        providers: z.array(
          z.looseObject({ id: z.string(), languageSelection: z.string() }),
        ),
      })
      .parse(await handler(makeArgs({})));

    const byId = new Map(result.providers.map((p) => [p.id, p]));
    expect(byId.get("deepgram")?.languageSelection).toBe("manual");
    expect(byId.get("google-gemini")?.languageSelection).toBe("auto");
  });

  // -- Success path ---------------------------------------------------------

  test("returns transcribed text with provider and boundary ids", async () => {
    const { handler } = getRoute("stt/transcribe");
    const result = z
      .looseObject({
        text: z.string(),
        providerId: z.string(),
        boundaryId: z.string(),
      })
      .parse(
        await handler(
          makeArgs({
            audioBase64: toBase64("fake-audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      );

    expect(result.text).toBe("hello world");
    expect(result.providerId).toBe("openai-whisper");
    expect(result.boundaryId).toBe("daemon-batch");
  });

  test("accepts optional source parameter", async () => {
    const { handler } = getRoute("stt/transcribe");
    const result = await handler(
      makeArgs({
        audioBase64: toBase64("fake-audio-data"),
        mimeType: "audio/wav",
        source: "dictation",
      }),
    );

    expect(result).toBeDefined();
  });

  // -- Malformed body -------------------------------------------------------

  test("throws 400 when audioBase64 is missing", async () => {
    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () => handler(makeArgs({ mimeType: "audio/wav" })),
      400,
      "BAD_REQUEST",
    );
    expect(err.message).toContain("audioBase64");
  });

  test("throws 400 when audioBase64 is empty string", async () => {
    const { handler } = getRoute("stt/transcribe");
    await expectRouteError(
      () => handler(makeArgs({ audioBase64: "", mimeType: "audio/wav" })),
      400,
      "BAD_REQUEST",
    );
  });

  test("throws 400 when mimeType is missing", async () => {
    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () => handler(makeArgs({ audioBase64: toBase64("data") })),
      400,
      "BAD_REQUEST",
    );
    expect(err.message).toContain("mimeType");
  });

  test("throws 400 when mimeType does not start with audio/", async () => {
    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () =>
        handler(
          makeArgs({ audioBase64: toBase64("data"), mimeType: "text/plain" }),
        ),
      400,
      "BAD_REQUEST",
    );
    expect(err.message).toContain("mimeType");
    expect(err.message).toContain("audio/");
  });

  // -- Empty audio after decode ---------------------------------------------

  test("throws 400 when decoded audio payload is empty", async () => {
    const { handler } = getRoute("stt/transcribe");
    await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: Buffer.from("").toString("base64"),
            mimeType: "audio/wav",
          }),
        ),
      400,
    );
  });

  // -- Missing provider (503) -----------------------------------------------

  test("throws 503 when no STT provider is configured", async () => {
    keys.clear();

    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      503,
      "SERVICE_UNAVAILABLE",
    );
    expect(err.message).toContain("configured");
  });

  test("surfaces a typed resolver error verbatim instead of the generic copy", async () => {
    // A streaming-only provider IS configured, so the "nothing configured"
    // and "not available" strings would both send the caller looking for a
    // problem that does not exist.
    const reason =
      'Deepgram Flux is streaming-only. Batch transcription requires the deepgram provider: set services.stt.provider to "deepgram".';
    setConfig("services", {
      stt: { provider: "deepgram", providers: { deepgram: { model: "flux" } } },
    });

    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      503,
      "SERVICE_UNAVAILABLE",
    );
    expect(err.message).toBe(reason);
  });

  // -- Timeout --------------------------------------------------------------

  test("throws 504 when transcription times out", async () => {
    timeout = true;

    const { handler } = getRoute("stt/transcribe");
    await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      504,
      "GATEWAY_TIMEOUT",
    );
  });

  // -- Provider failure (various categories) --------------------------------

  test("throws 401 for auth errors from provider", async () => {
    status = 401;

    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      401,
      "UNAUTHORIZED",
    );
    expect(err.message).toContain("credentials");
  });

  test("throws 429 for rate-limit errors from provider", async () => {
    status = 429;

    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      429,
      "RATE_LIMITED",
    );
    expect(err.message).toContain("rate limit");
  });

  test("throws 400 for invalid-audio errors from provider", async () => {
    status = 400;

    const { handler } = getRoute("stt/transcribe");
    const err = await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      400,
      "BAD_REQUEST",
    );
    expect(err.message).toContain("rejected");
  });

  test("throws 502 for generic provider errors", async () => {
    status = 500;

    const { handler } = getRoute("stt/transcribe");
    await expectRouteError(
      () =>
        handler(
          makeArgs({
            audioBase64: toBase64("audio-data"),
            mimeType: "audio/wav",
          }),
        ),
      502,
      "BAD_GATEWAY",
    );
  });

  // -- File transcription: provider error categorization --------------------

  async function withTempAudioFile(
    run: (filePath: string) => Promise<void>,
  ): Promise<void> {
    const filePath = join(tmpdir(), `cadet-stt-test-${randomUUID()}.wav`);
    await writeFile(filePath, Buffer.from("fake-audio"));
    try {
      await run(filePath);
    } finally {
      await unlink(filePath).catch(() => {});
    }
  }

  test("transcribe-file maps provider auth failures (403) to 401", async () => {
    // Reproduces JARVIS-994: a raw Gemini 403 denial must surface as an
    // actionable 401, not a generic 502, and must not be treated as a
    // daemon-level error.
    provider("google-gemini");
    status = 403;

    await withTempAudioFile(async (filePath) => {
      const { handler } = getRoute("stt/transcribe-file");
      const err = await expectRouteError(
        () => handler(makeArgs({ filePath })),
        401,
        "UNAUTHORIZED",
      );
      expect(err.message).toContain("credentials");
    });
  });

  test("transcribe-file maps generic provider failures to 502", async () => {
    status = 500;

    await withTempAudioFile(async (filePath) => {
      const { handler } = getRoute("stt/transcribe-file");
      await expectRouteError(
        () => handler(makeArgs({ filePath })),
        502,
        "BAD_GATEWAY",
      );
    });
  });

  test("transcribe-file maps ffmpeg failures to 502 even when stderr contains a status-like number", async () => {
    // Guards against ffmpeg stderr (or a user-supplied path) deciding the HTTP
    // category: a conversion failure whose message contains "403" must stay a
    // 502 conversion error, not become a misleading 401 auth error.
    writeFileSync(
      join(dir, "ffmpeg"),
      '#!/bin/sh\necho "Error opening /tmp/403/clip.wav" >&2\nexit 1\n',
    );

    await withTempAudioFile(async (filePath) => {
      const { handler } = getRoute("stt/transcribe-file");
      await expectRouteError(
        () => handler(makeArgs({ filePath })),
        502,
        "BAD_GATEWAY",
      );
    });
  });
});
