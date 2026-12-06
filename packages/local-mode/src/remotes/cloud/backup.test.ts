import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cloudAuth from "../../cloud-auth";
import * as cloudBackups from "./backup";
import * as rootBackup from "../../root-backup";
import * as backupOps from "../../backup-ops";
import type { LockfileAssistant } from "../../lockfile-contract";
import { backupAssistant } from "../../operations/backup";

import { afterEach, describe, mock } from "bun:test";

const directory = mkdtempSync(join(tmpdir(), "backup-operation-test-"));
const readToken = spyOn(cloudAuth, "readCloudToken");
const cloudBackup = spyOn(cloudBackups, "createCloudBackup");
const backupDir = spyOn(backupOps, "getBackupsDir").mockReturnValue(directory);
const capture = spyOn(rootBackup, "createRootBackup");

beforeEach(() => {
  capture.mockReset();
  cloudBackup.mockReset();
  readToken.mockReset();
  capture.mockImplementation(async (_entry, path) => {
    writeFileSync(path, "tar archive");
  });
  readToken.mockReturnValue("session-token");
  cloudBackup.mockResolvedValue(undefined);
});
afterAll(() => {
  for (const spy of [readToken, cloudBackup, backupDir, capture])
    spy.mockRestore();
  rmSync(directory, { recursive: true, force: true });
});

for (const topology of ["local", "docker"] as const) {
  test(`${topology} backup captures the roots archive without session auth`, async () => {
    const entry: LockfileAssistant = {
      assistantId: "test",
      cloud: topology,
      port: 7830,
    };
    const result = await backupAssistant(entry);
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === "roots") {
      expect(result.path).toMatch(
        new RegExp(`^${directory}/test-.*\\.tar\\.gz$`),
      );
    }
    expect(capture).toHaveBeenCalledWith(
      entry,
      expect.stringMatching(new RegExp(`^${directory}/test-.*\\.tar\\.gz$`)),
    );
    expect(readToken).not.toHaveBeenCalled();
    expect(cloudBackup).not.toHaveBeenCalled();
  });
}

test("cloud backup rides the cloud API with the stored session token", async () => {
  const entry: LockfileAssistant = {
    assistantId: "cloud-test",
    cloud: "cloud",
  };
  const result = await backupAssistant(entry);
  expect(result).toEqual({ ok: true, kind: "cloud" });
  expect(cloudBackup).toHaveBeenCalledWith(entry, "session-token");
  expect(capture).not.toHaveBeenCalled();
});

test("cloud backup without a session refuses with the login pointer", async () => {
  const entry: LockfileAssistant = {
    assistantId: "cloud-test",
    cloud: "cloud",
  };
  readToken.mockReturnValue(null);
  const result = await backupAssistant(entry);
  expect(result).toEqual({
    ok: false,
    status: 401,
    error: "Not logged in. Run 'cadet login' first.",
  });
  expect(cloudBackup).not.toHaveBeenCalled();
});

test("a topology hosted elsewhere refuses", async () => {
  const entry = {
    assistantId: "remote-test",
    cloud: "baseten",
  } as unknown as LockfileAssistant;
  const result = await backupAssistant(entry);
  expect(result).toEqual({
    ok: false,
    status: 400,
    error:
      "Backup for 'baseten' must run on its host; only local, Docker and cloud backups are supported.",
  });
  expect(capture).not.toHaveBeenCalled();
  expect(cloudBackup).not.toHaveBeenCalled();
});

// merged from packages/local-mode/src/cloud-backup.test.ts
const cloud_backup__authHeadersSpy = spyOn(
  cloudAuth,
  "cloudAuthHeaders",
).mockResolvedValue({
  "Content-Type": "application/cloud_backup__json",
  "X-Session-Token": "test-cloud-token",
  "Cadet-Organization-Id": "org-1",
});
const cloud_backup__invalidateOrgIdCacheSpy = spyOn(
  cloudAuth,
  "invalidateOrgIdCache",
).mockImplementation(() => {});
const cloud_backup__getCloudUrlSpy = spyOn(
  shared,
  "getCloudBaseUrl",
).mockReturnValue("https://cloud.mycadet.ai");

afterAll(() => {
  cloud_backup__authHeadersSpy.mockRestore();
  cloud_backup__invalidateOrgIdCacheSpy.mockRestore();
  cloud_backup__getCloudUrlSpy.mockRestore();
});

let cloud_backup__originalFetch: typeof globalThis.fetch;
let cloud_backup__fetchCalls: Array<{ url: string; method: string }>;
let cloud_backup__responses: Array<() => Response>;

beforeEach(() => {
  cloud_backup__originalFetch = globalThis.fetch;
  cloud_backup__fetchCalls = [];
  cloud_backup__responses = [];
  globalThis.fetch = mock(
    async (url: string | URL | Request, init?: RequestInit) => {
      cloud_backup__fetchCalls.push({
        url: typeof url === "string" ? url : url.toString(),
        method: init?.method ?? "GET",
      });
      const next = cloud_backup__responses.shift();
      if (!next) {
        throw new Error("unexpected fetch");
      }
      return next();
    },
  ) as unknown as typeof globalThis.fetch;
  cloud_backup__authHeadersSpy.mockClear();
  cloud_backup__invalidateOrgIdCacheSpy.mockClear();
  cloud_backup__getCloudUrlSpy.mockClear();
});

afterEach(() => {
  globalThis.fetch = cloud_backup__originalFetch;
});

const cloud_backup__ENTRY: LockfileAssistant = {
  cloud: "cloud",
  assistantId: "11111111-2222-3333-4444-555555555555",
};
const cloud_backup__BACKUPS_URL = `https://cloud.mycadet.ai/v1/assistants/${cloud_backup__ENTRY.assistantId}/backups/`;
const cloud_backup__FAST_POLL = { pollIntervalMs: 1, timeoutMs: 200 };

function cloud_backup__json(body: unknown, status = 200): () => Response {
  return () => Response.cloud_backup__json(body, { status });
}

describe("listCloudBackups", () => {
  test("returns created_at of ready snapshots only", async () => {
    cloud_backup__responses.push(
      cloud_backup__json({
        backups: [
          { created_at: "2026-09-15T11:00:00Z", ready_to_use: true },
          { created_at: "2026-09-15T11:30:00Z", ready_to_use: false },
          { created_at: "2026-09-15T10:00:00Z" },
        ],
      }),
    );

    const result = await listCloudBackups(
      cloud_backup__ENTRY,
      "test-cloud-token",
    );

    expect(result).toEqual(["2026-09-15T11:00:00Z", "2026-09-15T10:00:00Z"]);
    expect(cloud_backup__fetchCalls[0]).toEqual({
      url: cloud_backup__BACKUPS_URL,
      method: "GET",
    });
    expect(cloud_backup__authHeadersSpy).toHaveBeenCalledWith(
      "test-cloud-token",
    );
  });

  test("refreshes the org id cache and retries once on 401", async () => {
    cloud_backup__responses.push(
      () => new Response("unauthorized", { status: 401 }),
    );
    cloud_backup__responses.push(cloud_backup__json({ backups: [] }));

    const result = await listCloudBackups(
      cloud_backup__ENTRY,
      "test-cloud-token",
    );

    expect(result).toEqual([]);
    expect(cloud_backup__fetchCalls).toHaveLength(2);
    expect(cloud_backup__invalidateOrgIdCacheSpy).toHaveBeenCalledWith(
      "test-cloud-token",
    );
  });

  test("throws on a persistent error", async () => {
    cloud_backup__responses.push(
      () => new Response("Bad gateway", { status: 502 }),
    );

    await expect(
      listCloudBackups(cloud_backup__ENTRY, "test-cloud-token"),
    ).rejects.toThrow("Cadet Cloud backup list failed (502): Bad gateway");
  });
});

describe("createCloudBackup", () => {
  test("returns immediately when the POST reports the snapshot ready", async () => {
    cloud_backup__responses.push(
      cloud_backup__json({ snapshot_name: "snap-1", ready_to_use: true }, 201),
    );

    await createCloudBackup(
      cloud_backup__ENTRY,
      "test-cloud-token",
      cloud_backup__FAST_POLL,
    );

    expect(cloud_backup__fetchCalls).toEqual([
      { url: cloud_backup__BACKUPS_URL, method: "POST" },
    ]);
  });

  test("polls the listing until the new snapshot is ready", async () => {
    cloud_backup__responses.push(
      cloud_backup__json({ snapshot_name: "snap-1", ready_to_use: false }, 201),
    );
    cloud_backup__responses.push(
      cloud_backup__json({
        backups: [{ snapshot_name: "snap-1", ready_to_use: false }],
      }),
    );
    cloud_backup__responses.push(
      cloud_backup__json({
        backups: [
          { snapshot_name: "older", ready_to_use: true },
          { snapshot_name: "snap-1", ready_to_use: true },
        ],
      }),
    );

    await createCloudBackup(
      cloud_backup__ENTRY,
      "test-cloud-token",
      cloud_backup__FAST_POLL,
    );

    expect(cloud_backup__fetchCalls.map((call) => call.method)).toEqual([
      "POST",
      "GET",
      "GET",
    ]);
  });

  test("another ready snapshot does not satisfy the wait", async () => {
    cloud_backup__responses.push(
      cloud_backup__json({ snapshot_name: "snap-1" }, 201),
    );
    cloud_backup__responses.push(
      cloud_backup__json({
        backups: [{ snapshot_name: "older", ready_to_use: true }],
      }),
    );
    cloud_backup__responses.push(
      cloud_backup__json({
        backups: [{ snapshot_name: "snap-1", ready_to_use: true }],
      }),
    );

    await createCloudBackup(
      cloud_backup__ENTRY,
      "test-cloud-token",
      cloud_backup__FAST_POLL,
    );

    expect(cloud_backup__fetchCalls).toHaveLength(3);
  });

  test("throws when the snapshot is not ready before the timeout", async () => {
    cloud_backup__responses.push(
      cloud_backup__json({ snapshot_name: "snap-1", ready_to_use: false }, 201),
    );
    const pending = cloud_backup__json({
      backups: [{ snapshot_name: "snap-1", ready_to_use: false }],
    });
    for (let i = 0; i < 1000; i++) {
      cloud_backup__responses.push(pending);
    }

    await expect(
      createCloudBackup(cloud_backup__ENTRY, "test-cloud-token", {
        pollIntervalMs: 1,
        timeoutMs: 30,
      }),
    ).rejects.toThrow("Cadet Cloud backup snap-1 was not ready after 0s");
  });

  test("throws when the POST fails", async () => {
    cloud_backup__responses.push(
      () => new Response('{"detail":"Bad gateway"}', { status: 502 }),
    );

    await expect(
      createCloudBackup(
        cloud_backup__ENTRY,
        "test-cloud-token",
        cloud_backup__FAST_POLL,
      ),
    ).rejects.toThrow("Cadet Cloud backup create failed (502)");
    expect(cloud_backup__fetchCalls).toHaveLength(1);
  });

  test("throws when the POST returns no snapshot name", async () => {
    cloud_backup__responses.push(cloud_backup__json({}, 201));

    await expect(
      createCloudBackup(
        cloud_backup__ENTRY,
        "test-cloud-token",
        cloud_backup__FAST_POLL,
      ),
    ).rejects.toThrow("no snapshot name");
  });

  test("a listing failure while waiting is fatal", async () => {
    cloud_backup__responses.push(
      cloud_backup__json({ snapshot_name: "snap-1" }, 201),
    );
    cloud_backup__responses.push(
      () => new Response("Bad gateway", { status: 502 }),
    );

    await expect(
      createCloudBackup(
        cloud_backup__ENTRY,
        "test-cloud-token",
        cloud_backup__FAST_POLL,
      ),
    ).rejects.toThrow("Cadet Cloud backup list failed (502)");
  });
});
