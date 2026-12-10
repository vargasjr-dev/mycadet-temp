/**
 * Test harness for the phone-calls sandbox tools: swaps global fetch for a
 * recorder that replays scripted daemon responses. Each test file calls
 * `installDaemonStub()` in its own beforeEach and `uninstallDaemonStub()` in
 * afterEach — bun evaluates this module once per process, so the hooks must
 * live in the importing files. The wire shapes asserted against are the
 * calls routes' contracts.
 */

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

export const recorded: RecordedRequest[] = [];
export const responses: Array<{ status: number; body: unknown }> = [];

const stubbedFetch: typeof fetch = Object.assign(
  async (
    input: Request | string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(init?.headers ?? {})) {
      headers[key] = String(value);
    }
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") {
      const parsed: unknown = JSON.parse(init.body);
      if (isRecord(parsed)) {
        body = parsed;
      }
    }
    recorded.push({ url, method: init?.method ?? "GET", headers, body });
    const next = responses.shift() ?? {
      status: 404,
      body: { error: { message: "no stub" } },
    };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { "content-type": "application/json" },
    });
  },
  { preconnect: () => {} },
);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const originalFetch = globalThis.fetch;
const originalConversationId = process.env.__CONVERSATION_ID;

/** Swap in the recorder and seed the conversation id the tools read. */
export function installDaemonStub(): void {
  recorded.length = 0;
  responses.length = 0;
  process.env.__CONVERSATION_ID = "conv-test-1";
  globalThis.fetch = stubbedFetch;
}

/** Restore the real fetch and the ambient conversation id. */
export function uninstallDaemonStub(): void {
  globalThis.fetch = originalFetch;
  if (originalConversationId === undefined) {
    delete process.env.__CONVERSATION_ID;
  } else {
    process.env.__CONVERSATION_ID = originalConversationId;
  }
}
