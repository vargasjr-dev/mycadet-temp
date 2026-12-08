import { afterEach, describe, expect, test } from "bun:test";

import {
  generateImageLocal,
  LocalImageError,
  mapLocalImageGenError,
} from "./local-image-service.js";
import type { LocalCredentials } from "./types.js";

const credentials: LocalCredentials = {
  type: "local",
  baseUrl: "http://127.0.0.1:7860",
};

const PNG_B64 = Buffer.from("png-bytes").toString("base64");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type Call = { url: string; init: RequestInit };

const originalFetch = globalThis.fetch;

function installFetch(handler: (call: Call) => Response | Promise<Response>): {
  calls: Call[];
} {
  const calls: Call[] = [];
  const stub = (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const call: Call = { url, init: init ?? {} };
    calls.push(call);
    return Promise.resolve(handler(call));
  };
  globalThis.fetch = Object.assign(stub, { preconnect: () => {} });
  return { calls };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("generateImageLocal", () => {
  test("posts txt2img once and returns every base64 image", async () => {
    const fetch = installFetch(() =>
      jsonResponse({ images: [PNG_B64, PNG_B64] }),
    );

    const result = await generateImageLocal(credentials, {
      prompt: "a lighthouse",
      mode: "generate",
      variants: 2,
    });

    expect(result.images).toHaveLength(2);
    expect(result.images[0]).toEqual({
      mimeType: "image/png",
      dataBase64: PNG_B64,
    });
    expect(result.resolvedModel).toBe("server default");

    const [call] = fetch.calls;
    expect(call!.url).toBe("http://127.0.0.1:7860/sdapi/v1/txt2img");
    const body = JSON.parse(String(call!.init.body));
    expect(body.prompt).toBe("a lighthouse");
    expect(body.batch_size).toBe(2);
    expect(body.seed).toBe(-1);
  });

  test("a data-URL prefixed image is stripped to raw base64", async () => {
    installFetch(() =>
      jsonResponse({ images: [`data:image/png;base64,${PNG_B64}`] }),
    );

    const result = await generateImageLocal(credentials, {
      prompt: "x",
      mode: "generate",
    });

    expect(result.images[0]!.dataBase64).toBe(PNG_B64);
  });

  test("edit mode posts img2img with the first source image", async () => {
    const fetch = installFetch(() => jsonResponse({ images: [PNG_B64] }));

    await generateImageLocal(credentials, {
      prompt: "make it night",
      mode: "edit",
      sourceImages: [
        { mimeType: "image/png", dataBase64: PNG_B64 },
        { mimeType: "image/png", dataBase64: "second" },
      ],
    });

    const body = JSON.parse(String(fetch.calls[0]!.init.body));
    expect(fetch.calls[0]!.url).toContain("/sdapi/v1/img2img");
    expect(body.init_images).toEqual([PNG_B64]);
    expect(body.denoising_strength).toBeGreaterThan(0);
  });

  test("a model override best-effort sets the checkpoint first", async () => {
    const fetch = installFetch((call) => {
      if (call.url.endsWith("/options")) {
        return new Response("", { status: 500 });
      }
      return jsonResponse({ images: [PNG_B64] });
    });

    const result = await generateImageLocal(credentials, {
      prompt: "x",
      mode: "generate",
      model: "sd_xl_base_1.0",
    });

    expect(result.resolvedModel).toBe("sd_xl_base_1.0");
    expect(fetch.calls[0]!.url).toContain("/sdapi/v1/options");
    expect(
      JSON.parse(String(fetch.calls[0]!.init.body)).sd_model_checkpoint,
    ).toBe("sd_xl_base_1.0");
  });

  test("an optional key rides as HTTP Basic", async () => {
    const fetch = installFetch(() => jsonResponse({ images: [PNG_B64] }));

    await generateImageLocal(
      { ...credentials, apiKey: "user:pass" },
      { prompt: "x", mode: "generate" },
    );

    expect(fetch.calls.at(-1)!.init.headers).toMatchObject({
      Authorization: `Basic ${btoa("user:pass")}`,
    });
  });

  test("an unreachable server names the URL", async () => {
    installFetch(() => {
      throw new Error("fetch failed");
    });

    const err = await generateImageLocal(credentials, {
      prompt: "x",
      mode: "generate",
    }).catch((e) => e);

    expect(err).toBeInstanceOf(LocalImageError);
    expect(mapLocalImageGenError(err)).toContain(
      "Could not reach the local image server at http://127.0.0.1:7860",
    );
  });

  test("a server error response carries the status and body", async () => {
    installFetch(() => jsonResponse({ error: "OOM" }, 500));

    const err = await generateImageLocal(credentials, {
      prompt: "x",
      mode: "generate",
    }).catch((e) => e);

    expect(err).toBeInstanceOf(LocalImageError);
    expect(mapLocalImageGenError(err)).toContain("500");
    expect(mapLocalImageGenError(err)).toContain("OOM");
  });

  test("an empty image list is an error, not a silent success", async () => {
    installFetch(() => jsonResponse({ images: [] }));

    const err = await generateImageLocal(credentials, {
      prompt: "x",
      mode: "generate",
    }).catch((e) => e);

    expect(mapLocalImageGenError(err)).toContain("no images");
  });

  test("an abort passes through unmapped", async () => {
    installFetch(() => {
      throw new DOMException("aborted", "AbortError");
    });
    const controller = new AbortController();
    controller.abort();

    const err = await generateImageLocal(credentials, {
      prompt: "x",
      mode: "generate",
      signal: controller.signal,
    }).catch((e) => e);

    expect(err instanceof Error && err.name === "AbortError").toBe(true);
  });
});
