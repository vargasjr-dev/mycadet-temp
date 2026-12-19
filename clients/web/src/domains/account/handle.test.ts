import { describe, expect, test } from "bun:test";

import {
  HANDLE_ERROR_COPY,
  checkAssistantHandleAvailable,
  updateAssistantHandle,
} from "./handle";

// ---------------------------------------------------------------------------
// HANDLE_ERROR_COPY parity with backend codes
// ---------------------------------------------------------------------------

describe("HANDLE_ERROR_COPY", () => {
  test("covers every backend error code", () => {
    const backendCodes = [
      "too_short",
      "too_long",
      "invalid_chars",
      "leading_underscore",
      "trailing_underscore",
      "leading_hyphen",
      "trailing_hyphen",
      "all_digits",
      "reserved",
      "taken",
    ];
    for (const code of backendCodes) {
      expect(HANDLE_ERROR_COPY).toHaveProperty(code);
      expect(typeof (HANDLE_ERROR_COPY as Record<string, string>)[code]).toBe(
        "string",
      );
    }
  });
});

function mockFetch(status: number, body: unknown): typeof globalThis.fetch {
  const impl = async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  return impl as unknown as typeof globalThis.fetch;
}

const ASSISTANT_ID = "01952ab4-1c43-7c20-9c5e-5b9c3a8a4421";

describe("updateAssistantHandle", () => {
  test("returns ok on 200", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(200, {
      id: ASSISTANT_ID,
      name: "My Assistant",
      handle: "my-bot",
    });
    try {
      const result = await updateAssistantHandle(ASSISTANT_ID, "my-bot");
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.data.handle).toBe("my-bot");
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  test("returns taken on 409", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(409, {
      detail: "This handle is already taken.",
      code: "taken",
    });
    try {
      const result = await updateAssistantHandle(ASSISTANT_ID, "claimed");
      expect(result.kind).toBe("taken");
      if (result.kind === "taken") {
        expect(result.message).toContain("taken");
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  test("returns invalid with code on 400 DRF error", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(400, {
      handle: [{ code: "too_short", string: "Must be at least 3 characters." }],
    });
    try {
      const result = await updateAssistantHandle(ASSISTANT_ID, "ab");
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.code).toBe("too_short");
        expect(result.message).toContain("3 characters");
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  test("returns invalid with null code when DRF gives plain string", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(400, {
      handle: ["Some message"],
    });
    try {
      const result = await updateAssistantHandle(ASSISTANT_ID, "ab");
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.code).toBeNull();
        expect(result.message).toBe("Some message");
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  test("returns error on 500", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(500, { detail: "boom" });
    try {
      const result = await updateAssistantHandle(ASSISTANT_ID, "anything");
      expect(result.kind).toBe("error");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("checkAssistantHandleAvailable", () => {
  test("returns availability data on 200", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(200, {
      available: true,
      code: null,
      message: null,
    });
    try {
      const result = await checkAssistantHandleAvailable(ASSISTANT_ID, "fresh");
      expect(result.available).toBe(true);
      expect(result.code).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
  });

  test("returns taken result on 200 with taken code", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(200, {
      available: false,
      code: "taken",
      message: "This handle is already taken.",
    });
    try {
      const result = await checkAssistantHandleAvailable(ASSISTANT_ID, "x");
      expect(result.available).toBe(false);
      expect(result.code).toBe("taken");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("throws on 429 so the save gate isn't locked", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(429, { detail: "rate limited" });
    try {
      await expect(
        checkAssistantHandleAvailable(ASSISTANT_ID, "noaflaherty"),
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = original;
    }
  });

  test("throws on 5xx so the save gate isn't locked", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(503, { detail: "boom" });
    try {
      await expect(
        checkAssistantHandleAvailable(ASSISTANT_ID, "noaflaherty"),
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = original;
    }
  });
});
