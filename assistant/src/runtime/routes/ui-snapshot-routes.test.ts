/**
 * Tests for the staged UI-snapshot routes.
 *
 * Covers the full daemon-side round trip with a mocked event hub:
 * - no capable client → clean error (no pending interaction left behind)
 * - happy path: request broadcast to the targeted client, result POST
 *   resolves the blocked request with the PNG and theme context
 * - same-actor binding: a result from the wrong client is rejected
 * - timeout: cancel broadcast + timed_out error shape
 * - late delivery: a result for an unknown requestId is tolerated
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../assistant-event-hub.js";

useWorkspaceDatabase();

interface FakeClient {
  clientId: string;
  actorPrincipalId?: string;
}

let fakeClient: FakeClient | undefined;
const broadcasts: Array<{
  msg: Record<string, unknown>;
  targetClientId?: string;
}> = [];

setBroadcastOverrideForTesting(
  (
    msg: Record<string, unknown>,
    _conversationId?: string,
    options?: { targetClientId?: string },
  ) => {
    broadcasts.push({ msg, targetClientId: options?.targetClientId });
  },
);
setHubClientsForTesting({
  getClientById: () => undefined,
  getActorPrincipalIdForClient: (clientId: string) =>
    fakeClient?.clientId === clientId ? fakeClient.actorPrincipalId : undefined,
  getMostRecentClientByCapability: () => fakeClient,
});

const { ROUTES } = await import("./ui-snapshot-routes.js");

const snapshotRoute = ROUTES.find((r) => r.operationId === "ui_snapshot")!;
const resultRoute = ROUTES.find(
  (r) => r.operationId === "host_ui_snapshot_result",
)!;

const PNG_BASE64 = Buffer.from("fake-png-bytes").toString("base64");

let workspaceDir: string;
let originalWorkspaceDir: string | undefined;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "ui-snapshot-test-"));
  originalWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
  fakeClient = undefined;
  broadcasts.length = 0;
});

afterEach(() => {
  if (originalWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = originalWorkspaceDir;
  }
  rmSync(workspaceDir, { recursive: true, force: true });
});

function writeTheme(content: string): void {
  mkdirSync(join(workspaceDir, "ui"), { recursive: true });
  writeFileSync(join(workspaceDir, "ui", "theme.json"), content);
}

const snapshotResultSchema = z.looseObject({
  ok: z.boolean(),
  error: z.string().optional(),
  themeSource: z.string(),
  timedOut: z.boolean().optional(),
  pngBase64: z.string().optional(),
  widthPx: z.number().optional(),
  themeIssues: z.array(z.string()).optional(),
});
const snapshotResultAcceptedSchema = z.looseObject({ accepted: z.boolean() });

describe("ui_snapshot", () => {
  test("fails cleanly when no capable client is connected", async () => {
    const result = snapshotResultSchema.parse(
      await snapshotRoute.handler({
        body: { view: "sampler" },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("desktop client");
    expect(result.themeSource).toBe("none");
    expect(broadcasts.length).toBe(0);
  });

  test("round trip: broadcasts the targeted request and resolves with the client's PNG", async () => {
    fakeClient = { clientId: "client-1", actorPrincipalId: "actor-1" };
    writeTheme(JSON.stringify({ version: 1, tokens: { accent: "#e8a04c" } }));

    const pending = Promise.resolve(
      snapshotRoute.handler({
        body: { view: "chat", timeoutMs: 5_000 },
      }),
    ).then((result) => snapshotResultSchema.parse(result));

    // The request event is broadcast synchronously at dispatch.
    expect(broadcasts.length).toBe(1);
    const request = broadcasts[0]!;
    expect(request.targetClientId).toBe("client-1");
    expect(request.msg.type).toBe("host_ui_snapshot_request");
    expect(request.msg.view).toBe("chat");
    expect(request.msg.tokens).toEqual({ accent: "#e8a04c" });

    const accepted = snapshotResultAcceptedSchema.parse(
      await resultRoute.handler({
        body: {
          requestId: request.msg.requestId,
          pngBase64: PNG_BASE64,
          widthPx: 1440,
          heightPx: 1520,
        },
        headers: {
          "x-cadet-client-id": "client-1",
          "x-cadet-actor-principal-id": "actor-1",
        },
      }),
    );
    expect(accepted.accepted).toBe(true);

    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.pngBase64).toBe(PNG_BASE64);
    expect(result.widthPx).toBe(1440);
    expect(result.themeSource).toBe("workspace");
  });

  test("rejects a result posted by a client other than the target", async () => {
    fakeClient = { clientId: "client-1", actorPrincipalId: "actor-1" };

    const pending = Promise.resolve(
      snapshotRoute.handler({
        body: { view: "sampler", timeoutMs: 5_000 },
      }),
    ).then((result) => snapshotResultSchema.parse(result));
    const requestId = broadcasts[0]!.msg.requestId;

    await expect(
      resultRoute.handler({
        body: { requestId, pngBase64: PNG_BASE64 },
        headers: {
          "x-cadet-client-id": "client-2",
          "x-cadet-actor-principal-id": "actor-2",
        },
      }),
    ).rejects.toThrow(/not the target/);

    // The legitimate client can still resolve it.
    await resultRoute.handler({
      body: { requestId, pngBase64: PNG_BASE64 },
      headers: {
        "x-cadet-client-id": "client-1",
        "x-cadet-actor-principal-id": "actor-1",
      },
    });
    const result = await pending;
    expect(result.ok).toBe(true);
  });

  test("times out with a cancel broadcast when the client never responds", async () => {
    fakeClient = { clientId: "client-1", actorPrincipalId: "actor-1" };

    const result = snapshotResultSchema.parse(
      await snapshotRoute.handler({
        body: { view: "sampler", timeoutMs: 50 },
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toContain("Timed out");
    const cancel = broadcasts.find(
      (b) => b.msg.type === "host_ui_snapshot_cancel",
    );
    expect(cancel).toBeDefined();
    expect(cancel!.targetClientId).toBe("client-1");
  });

  test("surfaces an invalid theme as themeSource invalid with issues, and omits tokens", async () => {
    fakeClient = { clientId: "client-1", actorPrincipalId: "actor-1" };
    writeTheme(JSON.stringify({ version: 1, tokens: { accent: "magenta" } }));

    const pending = Promise.resolve(
      snapshotRoute.handler({
        body: { view: "sampler", timeoutMs: 5_000 },
      }),
    ).then((result) => snapshotResultSchema.parse(result));

    const request = broadcasts[0]!;
    expect(request.msg.tokens).toBeUndefined();

    await resultRoute.handler({
      body: { requestId: request.msg.requestId, pngBase64: PNG_BASE64 },
      headers: {
        "x-cadet-client-id": "client-1",
        "x-cadet-actor-principal-id": "actor-1",
      },
    });

    const result = await pending;
    expect(result.themeSource).toBe("invalid");
    expect(result.themeIssues?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("host_ui_snapshot_result", () => {
  test("tolerates late delivery for an unknown requestId", async () => {
    const result = snapshotResultAcceptedSchema.parse(
      await resultRoute.handler({
        body: { requestId: "gone", pngBase64: PNG_BASE64 },
        headers: { "x-cadet-client-id": "client-1" },
      }),
    );
    expect(result.accepted).toBe(true);
  });

  test("rejects a missing requestId", async () => {
    await expect(
      resultRoute.handler({ body: { pngBase64: PNG_BASE64 } }),
    ).rejects.toThrow(/requestId/);
  });
});
