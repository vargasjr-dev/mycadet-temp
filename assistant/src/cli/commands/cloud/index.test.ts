import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import {
  runCloud,
  runCloudCaught,
  setupCloudIpcMock,
} from "./__tests__/helpers.js";

const ipc = setupCloudIpcMock();

describe("assistant cloud callback-routes list", () => {
  beforeEach(() => {
    ipc.calls = [];
    ipc.response = { ok: true, result: { routes: [] } };
  });

  test("returns empty list when no routes registered", async () => {
    const out = await runCloud(["callback-routes", "list", "--json"]);

    expect(ipc.calls[0][0]).toBe("cloud_callback_routes_list");

    const parsed = JSON.parse(out.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.routes).toEqual([]);
  });

  test("returns registered routes", async () => {
    const routes = [
      {
        id: "route-1",
        assistant_id: "019d6d4f-6dbd-779f-91d3-cb273b9429a5",
        type: "email",
        callback_path: "019d6d4f-6dbd-779f-91d3-cb273b9429a5/webhooks/email",
        callback_url:
          "https://dev-cloud.mycadet.ai/v1/gateway/callbacks/019d6d4f-6dbd-779f-91d3-cb273b9429a5/webhooks/email/",
      },
      {
        id: "route-2",
        assistant_id: "019d6d4f-6dbd-779f-91d3-cb273b9429a5",
        type: "telegram",
        callback_path: "019d6d4f-6dbd-779f-91d3-cb273b9429a5/webhooks/telegram",
        callback_url:
          "https://dev-cloud.mycadet.ai/v1/gateway/callbacks/019d6d4f-6dbd-779f-91d3-cb273b9429a5/webhooks/telegram/",
      },
    ];
    ipc.response = { ok: true, result: { routes } };

    const out = await runCloud(["callback-routes", "list", "--json"]);

    const parsed = JSON.parse(out.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.routes).toHaveLength(2);
    expect(parsed.routes[0].type).toBe("email");
    expect(parsed.routes[1].type).toBe("telegram");
  });

  test("fails when platform credentials are missing", async () => {
    ipc.response = {
      ok: false,
      error: "Cloud credentials not available",
      statusCode: 422,
    };

    const { thrown } = await runCloudCaught([
      "callback-routes",
      "list",
      "--json",
    ]);

    assert(thrown instanceof Error);
    expect(thrown.message).toBe("exitFromIpcResult called");
  });

  test("callback-routes register calls cloud_callback_routes_register", async () => {
    ipc.response = {
      ok: true,
      result: {
        callbackUrl:
          "https://dev-cloud.mycadet.ai/v1/gateway/callbacks/asst/webhooks/telegram/",
        callbackPath: "webhooks/telegram",
        type: "telegram",
      },
    };

    const out = await runCloud([
      "callback-routes",
      "register",
      "--path",
      "webhooks/telegram",
      "--type",
      "telegram",
      "--json",
    ]);

    expect(ipc.calls[0][0]).toBe("cloud_callback_routes_register");
    expect(ipc.calls[0][1].body).toHaveProperty("path", "webhooks/telegram");
    expect(ipc.calls[0][1].body).toHaveProperty("type", "telegram");

    const parsed = JSON.parse(out.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.callbackPath).toBe("webhooks/telegram");
  });
});

describe("assistant cloud status", () => {
  beforeEach(() => {
    ipc.calls = [];
    ipc.response = {
      ok: true,
      result: {
        isPlatform: false,
        baseUrl: "",
        assistantId: "",
        hasAssistantApiKey: false,
        hasWebhookSecret: false,
        available: false,
        organizationId: null,
        userId: null,
      },
    };
  });

  test("platform pod returns full status from context", async () => {
    ipc.response = {
      ok: true,
      result: {
        isPlatform: true,
        baseUrl: "https://cloud.mycadet.ai",
        assistantId: "asst-abc-123",
        hasAssistantApiKey: true,
        hasWebhookSecret: true,
        available: true,
        organizationId: "org-456",
        userId: "user-789",
      },
    };

    const out = await runCloud(["status", "--json"]);

    expect(ipc.calls[0][0]).toBe("cloud_status");

    const parsed = JSON.parse(out.join(""));
    expect(parsed.isPlatform).toBe(true);
    expect(parsed.baseUrl).toBe("https://cloud.mycadet.ai");
    expect(parsed.assistantId).toBe("asst-abc-123");
    expect(parsed.hasAssistantApiKey).toBe(true);
    expect(parsed.hasWebhookSecret).toBe(true);
    expect(parsed.available).toBe(true);
    expect(parsed.organizationId).toBe("org-456");
    expect(parsed.userId).toBe("user-789");
  });

  test("plain text mode does not emit JSON to stdout", async () => {
    const out = await runCloud(["status"]);

    // Plain-text mode logs via log.info; verify writeOutput (JSON) was NOT called
    expect(() => JSON.parse(out.join("").trim())).toThrow();
  });
});
