import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { fetchMock } from "../../__tests__/helpers/fetch-mock.js";
import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { credentialKey } from "../../security/credential-key.js";
import * as urlSafety from "./url-safety.js";
import {
  buildFetchResponseFromNodeResponse,
  executeWebFetch,
  getUpstreamStatus,
} from "./web-fetch.js";

// --- Mutable secure-key state (per test) -----------------------------------
// The REAL secure-keys module pinned to a live memory backend: provider keys
// resolve through the same credentialKey("firecrawl", "api_key") lookup they
// do in production.
const secureKeys = useMemorySecureKeyMap();
const FIRECRAWL_KEY = credentialKey("firecrawl", "api_key");

/** Seed the active web-fetch provider into the workspace config for real. */
function seedWebFetch(provider: string): void {
  setConfig("services", { "web-fetch": { provider } });
}

const { executeFirecrawlScrape, webFetchTool } = await import("./web-fetch.js");

const SCRAPE_URL = "api.firecrawl.dev/v2/scrape";

function scrapeResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("executeFirecrawlScrape", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns markdown content + metadata on success", async () => {
    globalThis.fetch = fetchMock(async () =>
      scrapeResponse({
        success: true,
        data: {
          markdown: "# Example\n\nHello from Firecrawl.",
          metadata: {
            title: "Example Domain",
            description: "An example page",
            url: "https://example.com/",
            statusCode: 200,
            contentType: "text/html",
          },
        },
      }),
    );

    const result = await executeFirecrawlScrape(
      { url: "https://example.com" },
      { apiKey: "fc-test-key" },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Hello from Firecrawl.");
    expect(result.content).toContain("Mode: markdown");
    expect(result.content).toContain("Title: Example Domain");
    const meta = result.activityMetadata?.webFetch;
    expect(meta?.provider).toBe("firecrawl");
    expect(meta?.status).toBe(200);
    expect(meta?.title).toBe("Example Domain");
    expect(meta?.finalUrl).toContain("example.com");
  });

  test("sends the correct request shape", async () => {
    let capturedUrl = "";
    let capturedBody: any = null;
    let capturedHeaders: Headers | null = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body));
        capturedHeaders = new Headers(init?.headers);
        return scrapeResponse({ success: true, data: { markdown: "ok" } });
      },
    );

    await executeFirecrawlScrape(
      { url: "https://example.com/docs" },
      { apiKey: "fc-test-key" },
    );

    expect(capturedUrl).toContain(SCRAPE_URL);
    expect(capturedBody.url).toBe("https://example.com/docs");
    expect(capturedBody.formats).toEqual(["markdown"]);
    expect(capturedBody.onlyMainContent).toBe(true);
    expect(capturedHeaders!.get("authorization")).toBe("Bearer fc-test-key");
    expect(capturedHeaders!.get("x-client-source")).toBe("mycadet");
  });

  test("honors max_chars windowing and emits a truncation notice", async () => {
    globalThis.fetch = fetchMock(async () =>
      scrapeResponse({
        success: true,
        data: { markdown: "abcdefghij", metadata: { statusCode: 200 } },
      }),
    );

    const result = await executeFirecrawlScrape(
      { url: "https://example.com", max_chars: 4 },
      { apiKey: "fc-key" },
    );
    expect(result.isError).toBe(false);
    expect(result.activityMetadata?.webFetch?.truncated).toBe(true);
    expect(result.status).toContain("truncated");
  });

  test("carries the provider's warning and a start past the end in metadata", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      scrapeResponse({
        success: true,
        warning: "The page was served from cache.",
        data: { markdown: "abcdefghij", metadata: { statusCode: 200 } },
      }),
    );

    const result = await executeFirecrawlScrape(
      { url: "https://example.com", start_index: 50 },
      { apiKey: "fc-key" },
    );
    expect(result.isError).toBe(false);
    const meta = result.activityMetadata?.webFetch;
    expect(meta?.providerWarning).toBe("The page was served from cache.");
    expect(meta?.startIndexPastEnd).toBe(true);
  });

  test("empty markdown yields a no-content marker, not an error", async () => {
    globalThis.fetch = fetchMock(async () =>
      scrapeResponse({ success: true, data: { markdown: "" } }),
    );

    const result = await executeFirecrawlScrape(
      { url: "https://example.com" },
      { apiKey: "fc-key" },
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("<no_content />");
  });

  test("rejects URLs with embedded credentials instead of forwarding them", async () => {
    let hit = false;
    globalThis.fetch = fetchMock(async () => {
      hit = true;
      return scrapeResponse({ success: true, data: { markdown: "x" } });
    });

    const result = await executeFirecrawlScrape(
      { url: "https://user:secret@example.com/page" },
      { apiKey: "fc-key" },
    );
    expect(hit).toBe(false); // never sent to Firecrawl
    expect(result.isError).toBe(true);
    expect(result.content).toContain("embedded credentials");
    // The secret must not leak into the surfaced url/metadata.
    expect(result.content).not.toContain("secret");
  });

  test("surfaces a payload-level failure on a 200 (success:false / error)", async () => {
    globalThis.fetch = fetchMock(async () =>
      scrapeResponse({
        success: false,
        error: "This website is no longer supported",
        data: {},
      }),
    );

    const result = await executeFirecrawlScrape(
      { url: "https://example.com" },
      { apiKey: "fc-key" },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("no longer supported");
  });

  test("surfaces invalid JSON as a clean error", async () => {
    globalThis.fetch = fetchMock(
      async () =>
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await executeFirecrawlScrape(
      { url: "https://example.com" },
      { apiKey: "fc-key" },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("invalid JSON");
  });

  test.each([401, 403])(
    "surfaces %d as an invalid-key error",
    async (status) => {
      globalThis.fetch = fetchMock(
        async () => new Response("Unauthorized", { status }),
      );

      const result = await executeFirecrawlScrape(
        { url: "https://example.com" },
        { apiKey: "bad-key" },
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Invalid or expired Firecrawl API key");
      expect(result.activityMetadata?.webFetch?.provider).toBe("firecrawl");
    },
  );

  test("retries 429 then surfaces a rate-limit error", async () => {
    let callCount = 0;
    globalThis.fetch = fetchMock(async () => {
      callCount++;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "retry-after": "0.01" },
      });
    });

    const result = await executeFirecrawlScrape(
      { url: "https://example.com" },
      { apiKey: "fc-key" },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("rate limit");
    expect(callCount).toBe(4); // 1 + DEFAULT_MAX_RETRIES
  });
});

describe("web_fetch provider dispatch", () => {
  const resolveAddresses = spyOn(urlSafety, "resolveHostAddresses");
  afterAll(() => resolveAddresses.mockRestore());
  let originalFetch: typeof globalThis.fetch;

  const execute = (input: Record<string, unknown>, ctx: any = {}) =>
    webFetchTool.execute(input, ctx);

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    seedWebFetch("default");
    secureKeys.delete(FIRECRAWL_KEY);
    resolveAddresses.mockResolvedValue([]);
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("routes to Firecrawl when provider=firecrawl and a key is set", async () => {
    seedWebFetch("firecrawl");
    secureKeys.set(FIRECRAWL_KEY, "fc-key");
    resolveAddresses.mockResolvedValue(["93.184.216.34"]); // public → passes the DNS safety gate
    let hitUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      hitUrl = String(input);
      return scrapeResponse({
        success: true,
        data: { markdown: "routed", metadata: { statusCode: 200 } },
      });
    });

    const result = await execute({ url: "https://example.com" });
    expect(hitUrl).toContain(SCRAPE_URL);
    expect(result.activityMetadata?.webFetch?.provider).toBe("firecrawl");
  });

  test("falls back to the built-in fetcher when provider=firecrawl but no key", async () => {
    seedWebFetch("firecrawl");
    secureKeys.delete(FIRECRAWL_KEY);
    let firecrawlHit = false;
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      if (
        typeof String(input) === "string" &&
        String(input).includes(SCRAPE_URL)
      ) {
        firecrawlHit = true;
      }
      return new Response("", { status: 200 });
    });

    const result = await execute({ url: "https://example.com" });
    // Built-in path runs (DNS stubbed to empty → resolve error), Firecrawl not hit.
    expect(firecrawlHit).toBe(false);
    expect(result.activityMetadata?.webFetch?.provider).toBe("default");
  });

  test("provider=default never touches Firecrawl", async () => {
    seedWebFetch("default");
    secureKeys.set(FIRECRAWL_KEY, "fc-key");
    let firecrawlHit = false;
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      if (
        typeof String(input) === "string" &&
        String(input).includes(SCRAPE_URL)
      ) {
        firecrawlHit = true;
      }
      return new Response("", { status: 200 });
    });

    const result = await execute({ url: "https://example.com" });
    expect(firecrawlHit).toBe(false);
    expect(result.activityMetadata?.webFetch?.provider).toBe("default");
  });

  test("private/local targets bypass Firecrawl and use the built-in fetcher", async () => {
    seedWebFetch("firecrawl");
    secureKeys.set(FIRECRAWL_KEY, "fc-key");
    let firecrawlHit = false;
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      if (
        typeof String(input) === "string" &&
        String(input).includes(SCRAPE_URL)
      ) {
        firecrawlHit = true;
      }
      return new Response("", { status: 200 });
    });

    const result = await execute({ url: "http://localhost:8080/admin" });
    expect(firecrawlHit).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.content.toLowerCase()).toContain("private");
    expect(result.activityMetadata?.webFetch?.provider).toBe("default");
  });

  test("a public host that DNS-resolves to a private IP is not sent to Firecrawl", async () => {
    seedWebFetch("firecrawl");
    secureKeys.set(FIRECRAWL_KEY, "fc-key");
    resolveAddresses.mockResolvedValue(["10.0.0.5"]); // public name, private address → blocked
    let firecrawlHit = false;
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      if (
        typeof String(input) === "string" &&
        String(input).includes(SCRAPE_URL)
      ) {
        firecrawlHit = true;
      }
      return new Response("", { status: 200 });
    });

    const result = await execute({
      url: "https://internal.example/secret?token=abc",
    });
    expect(firecrawlHit).toBe(false); // internal URL never leaked to Firecrawl
    expect(result.isError).toBe(true);
    expect(result.activityMetadata?.webFetch?.provider).toBe("default");
  });

  test("non-http(s) schemes are not sent to Firecrawl", async () => {
    seedWebFetch("firecrawl");
    secureKeys.set(FIRECRAWL_KEY, "fc-key");
    resolveAddresses.mockResolvedValue(["93.184.216.34"]);
    let firecrawlHit = false;
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      if (
        typeof String(input) === "string" &&
        String(input).includes(SCRAPE_URL)
      ) {
        firecrawlHit = true;
      }
      return new Response("", { status: 200 });
    });

    const result = await execute({ url: "ftp://example.com/file" });
    expect(firecrawlHit).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.activityMetadata?.webFetch?.provider).toBe("default");
  });
});

function installFetchMock(
  implementation: (url: string, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = fetchMock(
    (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert(typeof url === "string", "Expected the fetch URL to be a string");
      return implementation(url, init);
    },
  );
}

describe("web_fetch tool", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const executeWithMockFetch = (
    input: Record<string, unknown>,
    options?: {
      resolveHostAddresses?: (hostname: string) => Promise<string[]>;
      requestExecutor?: (
        url: URL,
        requestOptions: {
          signal: AbortSignal;
          headers: Record<string, string>;
          resolvedAddress?: string;
        },
      ) => Promise<Response>;
    },
  ) =>
    executeWebFetch(input, {
      ...options,
      requestExecutor:
        options?.requestExecutor ??
        ((url, requestOptions) =>
          globalThis.fetch(url.href, {
            method: "GET",
            redirect: "manual",
            signal: requestOptions.signal,
            headers: requestOptions.headers,
          })),
    });

  test("buildFetchResponseFromNodeResponse handles null-body statuses without throwing", async () => {
    const stream = Object.assign(new PassThrough(), {
      statusCode: 204,
      statusMessage: "No Content",
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
    stream.end("ignored body");

    const response = buildFetchResponseFromNodeResponse(stream);
    expect(response.status).toBe(204);
    expect(response.statusText).toBe("No Content");
    expect(await response.text()).toBe("");
  });

  test("buildFetchResponseFromNodeResponse does not throw on non-standard status codes", async () => {
    const stream = Object.assign(new PassThrough(), {
      statusCode: 999,
      statusMessage: "Request Denied",
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    stream.end("blocked by anti-bot gateway");

    const response = buildFetchResponseFromNodeResponse(stream);
    // The Response object clamps to a constructable code, but the real upstream
    // status is preserved for reporting.
    expect(response.status).toBe(502);
    expect(getUpstreamStatus(response)).toBe(999);
    expect(response.ok).toBe(false);
    expect(await response.text()).toBe("blocked by anti-bot gateway");
  });

  test("surfaces a non-standard status as a tool error instead of crashing", async () => {
    const result = await executeWithMockFetch(
      { url: "https://www.linkedin.com/jobs/view/123" },
      {
        requestExecutor: async () => {
          const stream = Object.assign(new PassThrough(), {
            statusCode: 999,
            statusMessage: "Request Denied",
            headers: { "content-type": "text/html; charset=utf-8" },
          });
          stream.end("<html><body>blocked</body></html>");
          return buildFetchResponseFromNodeResponse(stream);
        },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("HTTP 999");
    expect(result.activityMetadata?.webFetch?.status).toBe(999);
  });

  test("rejects missing url", async () => {
    const result = await executeWithMockFetch({});
    expect(result.isError).toBe(true);
    expect(result.content).toContain("url is required");
  });

  test("rejects non-http schemes", async () => {
    const result = await executeWithMockFetch({
      url: "ftp://example.com/file.txt",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("url must use http or https");
  });

  test("rejects path-only urls", async () => {
    const result = await executeWithMockFetch({ url: "/docs/getting-started" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("url is required");
  });

  test("adds https:// for bare hostnames", async () => {
    let requestedUrl = "";
    installFetchMock(async (url: string) => {
      requestedUrl = url;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "example.com/docs" });
    expect(result.isError).toBe(false);
    expect(requestedUrl).toBe("https://example.com/docs");
  });

  test("adds https:// for scheme-less host:port inputs", async () => {
    let requestedUrl = "";
    installFetchMock(async (url: string) => {
      requestedUrl = url;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "example.com:8443/docs" });
    expect(result.isError).toBe(false);
    expect(requestedUrl).toBe("https://example.com:8443/docs");
  });

  // ── SSRF protection: direct IP/hostname blocking ──────────────

  test("blocks localhost targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://localhost:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks 127.0.0.1 loopback targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://127.0.0.1:8080/admin",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks 10.x.x.x private network targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://10.0.0.1/internal",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks 192.168.x.x private network targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "http://192.168.1.1/" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks 172.16-31.x.x private network targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "http://172.16.0.1/" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks 169.254.x.x link-local targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://169.254.169.254/latest/meta-data/",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks 0.0.0.0 targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "http://0.0.0.0/" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks cloud metadata endpoint (metadata.google.internal)", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://metadata.google.internal/computeMetadata/v1/",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks .local mDNS suffix targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://my-nas.local/admin",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks CGNAT range 100.64-127.x.x targets", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://100.100.100.100/",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv4 limited broadcast targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://255.255.255.255/",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv4 multicast targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "http://224.0.0.1/" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv4 benchmarking targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({ url: "http://198.18.0.10/" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("allows public IP addresses", async () => {
    const result = await executeWithMockFetch(
      { url: "http://93.184.216.34/page" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response("public content", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
      },
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("public content");
  });

  test("allows public hostnames that resolve to public IPs", async () => {
    const result = await executeWithMockFetch(
      { url: "https://example.com/page" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response("public content", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
      },
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("public content");
  });

  // ── SSRF protection: DNS rebinding ────────────────────────────

  test("blocks hostnames that resolve to private addresses unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://evil.example.com/health" },
      {
        resolveHostAddresses: async () => ["10.0.0.5"],
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 10.0.0.5",
    );
    expect(called).toBe(false);
  });

  test("blocks hostnames that resolve to loopback via DNS rebinding", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://rebind.example.com/steal" },
      {
        resolveHostAddresses: async () => ["127.0.0.1"],
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 127.0.0.1",
    );
    expect(called).toBe(false);
  });

  test("blocks hostnames that resolve to IPv6 loopback via DNS", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://evil.example.com/steal" },
      {
        resolveHostAddresses: async () => ["::1"],
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address ::1",
    );
    expect(called).toBe(false);
  });

  test("blocks hostnames resolving to link-local 169.254.x.x (AWS metadata)", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://evil.example.com/metadata" },
      {
        resolveHostAddresses: async () => ["169.254.169.254"],
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 169.254.169.254",
    );
    expect(called).toBe(false);
  });

  test("blocks when any resolved address is private (mixed public/private DNS)", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://dual.example.com/" },
      {
        resolveHostAddresses: async () => ["93.184.216.34", "192.168.1.1"],
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 192.168.1.1",
    );
    expect(called).toBe(false);
  });

  // ── SSRF protection: redirect-to-internal-IP ──────────────────

  test("blocks redirects to 10.x.x.x private targets", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://10.0.0.1/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirects to 192.168.x.x private targets", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://192.168.0.1/admin" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirects to 169.254.169.254 (cloud metadata via redirect)", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirect chain where intermediate hop resolves to private IP", async () => {
    let callCount = 0;

    const result = await executeWithMockFetch(
      { url: "https://example.com/start" },
      {
        resolveHostAddresses: async (hostname) => {
          if (hostname === "example.com") {
            return ["93.184.216.34"];
          }
          if (hostname === "evil-redirect.example") {
            return ["192.168.1.100"];
          }
          return ["93.184.216.34"];
        },
        requestExecutor: async (_url, _requestOptions) => {
          callCount++;
          if (callCount === 1) {
            return new Response("", {
              status: 302,
              headers: { location: "https://evil-redirect.example/steal" },
            });
          }
          return new Response("should-not-be-fetched", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 192.168.1.100",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirect to non-http protocol", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "file:///etc/passwd" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to unsupported protocol",
    );
    expect(callCount).toBe(1);
  });

  test("blocks excessive redirects", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      return new Response("", {
        status: 302,
        headers: { location: `https://example.com/hop${callCount}` },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Too many redirects");
  });

  test("blocks hostnames that resolve to private addresses unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://example.com/health" },
      {
        resolveHostAddresses: async (hostname) =>
          hostname === "example.com" ? ["127.0.0.1"] : ["93.184.216.34"],
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 127.0.0.1",
    );
    expect(called).toBe(false);
  });

  test("times out while resolving initial host before any request is sent", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://example.com/health", timeout_seconds: 1 },
      {
        resolveHostAddresses: async () => await new Promise<string[]>(() => {}),
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("web fetch timed out after 1s");
    expect(called).toBe(false);
  });

  test("pins outbound requests to pre-resolved addresses when allow_private_network is false", async () => {
    const resolvedAddresses: string[] = [];

    const result = await executeWithMockFetch(
      { url: "https://example.com/health" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async (_url, requestOptions) => {
          resolvedAddresses.push(requestOptions.resolvedAddress ?? "");
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(resolvedAddresses).toEqual(["93.184.216.34"]);
  });

  test("retries pinned requests across resolved addresses when earlier addresses fail", async () => {
    const resolvedAddresses: string[] = [];

    const result = await executeWithMockFetch(
      { url: "https://example.com/health" },
      {
        resolveHostAddresses: async () => ["2001:db8::1", "93.184.216.34"],
        requestExecutor: async (_url, requestOptions) => {
          resolvedAddresses.push(requestOptions.resolvedAddress ?? "");
          if (requestOptions.resolvedAddress === "2001:db8::1") {
            throw new Error("connect ECONNREFUSED");
          }
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(resolvedAddresses).toEqual(["2001:db8::1", "93.184.216.34"]);
  });

  test("includes URL userinfo credentials in authorization header for pinned requests", async () => {
    let authorizationHeader = "";

    const result = await executeWithMockFetch(
      { url: "https://user%20name:p%40ss@example.com/protected" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async (_url, requestOptions) => {
          authorizationHeader = requestOptions.headers.authorization ?? "";
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(authorizationHeader).toBe(
      `Basic ${Buffer.from("user name:p@ss", "utf8").toString("base64")}`,
    );
  });

  test("requests identity encoding for pinned requests", async () => {
    let acceptEncodingHeader = "";

    const result = await executeWithMockFetch(
      { url: "https://example.com/protected" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async (_url, requestOptions) => {
          acceptEncodingHeader =
            requestOptions.headers["Accept-Encoding"] ?? "";
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(acceptEncodingHeader).toBe("identity");
  });

  test("strips URL userinfo before default fetch execution while preserving authorization header", async () => {
    let requestedUrl = "";
    let authorizationHeader = "";
    installFetchMock(async (url: string, init?: RequestInit) => {
      requestedUrl = url;
      authorizationHeader =
        new Headers(init?.headers).get("authorization") ?? "";
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWebFetch({
      url: "https://user%20name:p%40ss@example.com/protected",
      allow_private_network: true,
    });

    expect(result.isError).toBe(false);
    expect(requestedUrl).toBe("https://example.com/protected");
    expect(authorizationHeader).toBe(
      `Basic ${Buffer.from("user name:p@ss", "utf8").toString("base64")}`,
    );
  });

  test("redacts URL userinfo in output metadata", async () => {
    const username = "demo";
    const credential = ["c", "r", "e", "d", "1", "2", "3"].join("");
    const credentialedUrl = new URL("https://example.com/protected");
    credentialedUrl.username = username;
    credentialedUrl.password = credential;

    const result = await executeWithMockFetch(
      { url: credentialedUrl.href },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain(
      "Requested URL: https://example.com/protected",
    );
    expect(result.content).toContain(
      "Final URL: https://example.com/protected",
    );
    expect(result.content).not.toContain("demo:cred123@");
  });

  test("redacts URL userinfo in resolution error messages", async () => {
    const username = "demo";
    const credential = ["c", "r", "e", "d", "1", "2", "3"].join("");
    const credentialedUrl = new URL("https://example.com/protected");
    credentialedUrl.username = username;
    credentialedUrl.password = credential;

    const result = await executeWithMockFetch(
      { url: credentialedUrl.href },
      {
        resolveHostAddresses: async () => [],
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "while fetching https://example.com/protected",
    );
    expect(result.content).not.toContain("demo:cred123@");
  });

  test("allows hostnames that resolve to private addresses when allow_private_network=true", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://example.com/health", allow_private_network: true },
      {
        resolveHostAddresses: async () => ["127.0.0.1"],
      },
    );
    expect(result.isError).toBe(false);
    expect(called).toBe(true);
  });

  test("blocks subdomain localhost targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://foo.localhost:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks bracketed IPv6 localhost targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://[::1]:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv4-mapped IPv6 localhost targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://[::ffff:127.0.0.1]:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv4-compatible IPv6 localhost targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://[::7f00:1]:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv6 multicast localhost targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://[ff02::1]:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("blocks IPv6 site-local targets unless explicitly enabled", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://[fec0::1]:3000/health",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing to fetch local/private network target",
    );
    expect(called).toBe(false);
  });

  test("allows localhost when allow_private_network=true", async () => {
    let called = false;
    installFetchMock(async () => {
      called = true;
      return new Response("local ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "http://localhost:3000/health",
      allow_private_network: true,
    });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("local ok");
    expect(called).toBe(true);
  });

  test("extracts readable text and metadata from HTML", async () => {
    installFetchMock(
      async () =>
        new Response(
          [
            "<html><head>",
            "<title>Example Title</title>",
            '<meta name="description" content="Example Description">',
            "</head><body>",
            '<script>window.evil = "ignore me";</script>',
            "<h1>Hello</h1><p>World</p>",
            "</body></html>",
          ].join(""),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
    );

    const result = await executeWithMockFetch({ url: "https://example.com" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Title: Example Title");
    expect(result.content).toContain("Description: Example Description");
    expect(result.content).toContain("Hello");
    expect(result.content).toContain("World");
    expect(result.content).not.toContain("window.evil");
  });

  test("extracts full meta descriptions that contain apostrophes", async () => {
    installFetchMock(
      async () =>
        new Response(
          [
            "<html><head>",
            `<meta name="description" content="We've updated our privacy policy">`,
            "</head><body>Body</body></html>",
          ].join(""),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
    );

    const result = await executeWithMockFetch({ url: "https://example.com" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain(
      `Description: We've updated our privacy policy`,
    );
  });

  test("extracts full og:description when quoted value contains double quotes", async () => {
    installFetchMock(
      async () =>
        new Response(
          [
            "<html><head>",
            `<meta content='She said "hello" today' property='og:description'>`,
            "</head><body>Body</body></html>",
          ].join(""),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
    );

    const result = await executeWithMockFetch({ url: "https://example.com" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain('Description: She said "hello" today');
  });

  test("keeps malformed decimal entities unchanged", async () => {
    installFetchMock(
      async () =>
        new Response("<html><body><p>Value: &#1a;</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );

    const result = await executeWithMockFetch({
      url: "https://example.com/entities",
    });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Value: &#1a;");
  });

  test("supports character windowing with start_index and max_chars", async () => {
    installFetchMock(
      async () =>
        new Response("ABCDEFGHIJKLMNOPQRSTUVWXYZ", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    );

    const result = await executeWithMockFetch({
      url: "https://example.com/letters",
      start_index: 5,
      max_chars: 4,
    });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Character Window: 5-9 of 26");
    expect(result.content).toContain("FGHI");
    expect(result.status).toContain("Output truncated by max_chars=4.");
  });

  test("rejects binary-like content types", async () => {
    installFetchMock(
      async () =>
        new Response("PNGDATA", {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );

    const result = await executeWithMockFetch({
      url: "https://example.com/image.png",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Unsupported content type");
  });

  test("rejects binary mime types even when parameters look text-like", async () => {
    installFetchMock(
      async () =>
        new Response("BINARYDATA", {
          status: 200,
          headers: {
            "content-type": "application/octet-stream; profile=text/plain",
          },
        }),
    );

    const result = await executeWithMockFetch({
      url: "https://example.com/download",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Unsupported content type");
  });

  test("returns error results for non-2xx responses", async () => {
    installFetchMock(
      async () =>
        new Response("missing page", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
          statusText: "Not Found",
        }),
    );

    const result = await executeWithMockFetch({
      url: "https://example.com/missing",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Error: HTTP 404");
    expect(result.content).toContain("missing page");
  });

  test("blocks redirects to localhost/private targets when allow_private_network is false", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://localhost:3000/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirects to IPv4 benchmarking targets when allow_private_network is false", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://198.18.0.10/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("pins redirect hops to their own pre-resolved addresses when allow_private_network is false", async () => {
    let callCount = 0;
    const resolvedAddresses: string[] = [];

    const result = await executeWithMockFetch(
      { url: "https://example.com/start" },
      {
        resolveHostAddresses: async (hostname) => {
          if (hostname === "example.com") {
            return ["93.184.216.34"];
          }
          if (hostname === "redirect.example") {
            return ["203.0.113.8"];
          }
          return ["93.184.216.34"];
        },
        requestExecutor: async (_url, requestOptions) => {
          callCount++;
          resolvedAddresses.push(requestOptions.resolvedAddress ?? "");
          if (callCount === 1) {
            return new Response("", {
              status: 302,
              headers: { location: "https://redirect.example/internal" },
            });
          }
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(resolvedAddresses).toEqual(["93.184.216.34", "203.0.113.8"]);
  });

  test("blocks redirects to subdomain localhost targets when allow_private_network is false", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://foo.localhost:3000/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirects when target host resolves to private addresses and allow_private_network is false", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "https://internal.example/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch(
      { url: "https://example.com/start" },
      {
        resolveHostAddresses: async (hostname) => {
          if (hostname === "example.com") {
            return ["93.184.216.34"];
          }
          if (hostname === "internal.example") {
            return ["10.0.0.8"];
          }
          return ["93.184.216.34"];
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "resolves to local/private network address 10.0.0.8",
    );
    expect(callCount).toBe(1);
  });

  test("times out while resolving redirect host before following the redirect", async () => {
    let callCount = 0;
    const result = await executeWithMockFetch(
      { url: "https://example.com/start", timeout_seconds: 1 },
      {
        resolveHostAddresses: async (hostname) => {
          if (hostname === "example.com") {
            return ["93.184.216.34"];
          }
          return await new Promise<string[]>(() => {});
        },
        requestExecutor: async () => {
          callCount++;
          return new Response("", {
            status: 302,
            headers: { location: "https://redirect.example/internal" },
          });
        },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("web fetch timed out after 1s");
    expect(callCount).toBe(1);
  });

  test("blocks redirects to IPv4-mapped IPv6 private targets when allow_private_network is false", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://[::ffff:7f00:1]:3000/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("blocks redirects to IPv4-compatible IPv6 private targets when allow_private_network is false", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://[::7f00:1]:3000/internal" },
        });
      }
      return new Response("should-not-be-fetched", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "Refusing redirect to local/private network target",
    );
    expect(callCount).toBe(1);
  });

  test("allows redirects to localhost/private targets when allow_private_network is true", async () => {
    let callCount = 0;
    installFetchMock(async (_url: string) => {
      callCount++;
      if (callCount === 1) {
        return new Response("", {
          status: 302,
          headers: { location: "http://localhost:3000/internal" },
        });
      }
      return new Response("internal ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    });

    const result = await executeWithMockFetch({
      url: "https://example.com/start",
      allow_private_network: true,
    });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("internal ok");
    expect(result.status).toContain("Followed 1 redirect(s).");
    expect(callCount).toBe(2);
  });

  test("Accept header includes text/markdown with highest priority", async () => {
    let capturedAcceptHeader = "";

    const result = await executeWithMockFetch(
      { url: "https://example.com/doc" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async (_url, requestOptions) => {
          capturedAcceptHeader = requestOptions.headers["Accept"] ?? "";
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    );

    expect(result.isError).toBe(false);
    // text/markdown should appear first (highest priority, no q-value)
    expect(capturedAcceptHeader.startsWith("text/markdown")).toBe(true);
    // text/html should have a lower q-value
    expect(capturedAcceptHeader).toContain("text/html;q=0.9");
  });

  test("markdown responses pass through without HTML conversion", async () => {
    const markdownContent = [
      "# Title",
      "",
      "Some **bold** text and `inline code`.",
      "",
      "```javascript",
      "const x = 42;",
      "```",
      "",
      "[Link text](https://example.com)",
    ].join("\n");

    const result = await executeWithMockFetch(
      { url: "https://example.com/readme.md" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response(markdownContent, {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("# Title");
    expect(result.content).toContain("**bold**");
    expect(result.content).toContain("```javascript");
    expect(result.content).toContain("const x = 42;");
    expect(result.content).toContain("[Link text](https://example.com)");
    expect(result.content).toContain("Mode: markdown");
  });

  test("markdown responses preserve indentation", async () => {
    const markdownContent = [
      "# Code Examples",
      "",
      "    indented code block",
      "    with multiple lines",
      "",
      "- top item",
      "  - sub-item",
      "    - deep sub-item",
      "",
      "```python",
      "  def hello():",
      '      print("world")',
      "```",
    ].join("\n");

    const result = await executeWithMockFetch(
      { url: "https://example.com/docs.md" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response(markdownContent, {
            status: 200,
            headers: { "content-type": "text/markdown" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    // normalizeMarkdown preserves indentation unlike normalizeText
    expect(result.content).toContain("    indented code block");
    expect(result.content).toContain("    with multiple lines");
    expect(result.content).toContain("  - sub-item");
    expect(result.content).toContain("    - deep sub-item");
    expect(result.content).toContain("  def hello():");
    expect(result.content).toContain('      print("world")');
  });

  test("x-markdown-tokens header is surfaced in output", async () => {
    const result = await executeWithMockFetch(
      { url: "https://example.com/doc.md" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response("# Hello", {
            status: 200,
            headers: {
              "content-type": "text/markdown",
              "x-markdown-tokens": "3150",
            },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Markdown-Tokens: 3150");
  });

  test("non-markdown responses still get HTML extraction as before", async () => {
    installFetchMock(
      async () =>
        new Response(
          [
            "<html><head>",
            "<title>HTML Page</title>",
            "</head><body>",
            '<script>window.evil = "ignore me";</script>',
            "<h1>Hello</h1><p>World</p>",
            "</body></html>",
          ].join(""),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
    );

    const result = await executeWithMockFetch({ url: "https://example.com" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Title: HTML Page");
    expect(result.content).toContain("Hello");
    expect(result.content).toContain("World");
    expect(result.content).not.toContain("window.evil");
    expect(result.content).toContain("Mode: extracted");
  });

  test("markdown responses skip HTML metadata extraction", async () => {
    const markdownWithHtmlLikeStrings = [
      "# My Document",
      "",
      "This mentions a <title>Fake Title</title> tag in markdown.",
      "",
      '<meta name="description" content="Fake Description">',
      "",
      "Regular markdown content.",
    ].join("\n");

    const result = await executeWithMockFetch(
      { url: "https://example.com/doc.md" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response(markdownWithHtmlLikeStrings, {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Mode: markdown");
    // No Title/Description metadata should be extracted from markdown content
    expect(result.content).not.toContain("Title: Fake Title");
    expect(result.content).not.toContain("Description: Fake Description");
    // The raw markdown content should still be present
    expect(result.content).toContain("<title>Fake Title</title>");
    expect(result.content).toContain("Regular markdown content.");
  });

  test("suggests JS rendering may be needed when HTML page returns very little text content", async () => {
    const spaHtml =
      '<!doctype html><html><head><title>My App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const result = await executeWithMockFetch(
      { url: "https://example.com/spa" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response(spaHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Extracted only");
    expect(result.content).toContain("JavaScript-rendered");
  });

  test("does not suggest browser skill when HTML page has substantial content", async () => {
    const richHtml = `<!doctype html><html><head><title>Docs</title></head><body><p>${"Lorem ipsum dolor sit amet. ".repeat(20)}</p></body></html>`;
    const result = await executeWithMockFetch(
      { url: "https://example.com/docs" },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response(richHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).not.toContain(
      "Extracted text content is very short",
    );
  });

  test("does not suggest JS rendering notice in raw mode even for sparse HTML", async () => {
    const spaHtml =
      '<!doctype html><html><head><title>My App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const result = await executeWithMockFetch(
      { url: "https://example.com/spa", raw: true },
      {
        resolveHostAddresses: async () => ["93.184.216.34"],
        requestExecutor: async () =>
          new Response(spaHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).not.toContain(
      "Extracted text content is very short",
    );
  });
});
