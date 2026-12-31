import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

// Snapshot the real modules before mocking so the module-scoped `afterAll`
// below can restore them — bun runs every test file in one process with a
// shared loader, and `mock.restore()` does not undo `mock.module()`.
const realBackupOp = { ...(await import("./backup")) };
const realRootBackup = { ...(await import("../root-backup")) };

const backupAssistantMock = mock(
  async (
    _entry: unknown,
  ): Promise<
    | { ok: true; kind: "cloud" }
    | { ok: true; kind: "roots"; path: string }
    | { ok: false; status: number; error: string }
  > => ({ ok: true, kind: "cloud" }),
);
const restoreRootBackupMock = mock(
  async (
    _entry: unknown,
    _file: string,
    _opts?: { dryRun?: boolean },
  ): Promise<string | undefined> => undefined,
);

mock.module("./backup", () => ({
  ...realBackupOp,
  backupAssistant: backupAssistantMock,
}));
mock.module("../root-backup", () => ({
  ...realRootBackup,
  restoreRootBackup: restoreRootBackupMock,
}));

// Restore the real modules once this file finishes so the mocks above do not
// leak into other test files in the same `bun test` run.
afterAll(() => {
  mock.module("./backup", () => realBackupOp);
  mock.module("../root-backup", () => realRootBackup);
});

import { readLockfile } from "../lockfile";
import { getBackupsDir } from "../backup-ops";
import { forwardOperatorRequest } from "./routes";

/**
 * Dispatches through the real dispatcher — the rows are its internals, so
 * the tests speak the mount's API, not the match/run seam.
 */
const dispatch = (
  path: string,
  method = "GET",
  body?: string,
): Promise<Response | null> =>
  forwardOperatorRequest(
    new Request(`http://operator.test${path}`, {
      method,
      ...(body !== undefined
        ? {
            body,
            headers: { "content-type": "application/json" },
          }
        : {}),
    }),
  );

const jsonBody = async (response: Response): Promise<unknown> =>
  JSON.parse(await response.text());

const DetailBody = z.object({ detail: z.string() });
const BackupsListBody = z.object({
  backups: z.array(
    z.object({
      snapshot_name: z.string(),
      created_at: z.string(),
      ready_to_use: z.boolean(),
      backup_type: z.string(),
    }),
  ),
});
const AdminAccessBody = z.object({ enabled: z.boolean() });
const ListBody = z.object({
  assistants: z.array(
    z.object({
      id: z.string(),
      allow_admin_access: z.boolean().optional(),
    }),
  ),
});

let tmpDir: string;
let lockfilePath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadet-management-op-"));
  lockfilePath = path.join(tmpDir, "cadet", "lockfile.json");
  process.env.XDG_CONFIG_HOME = tmpDir;
  process.env.XDG_DATA_HOME = tmpDir;
  delete process.env.CADET_CLOUD_TOKEN;
  backupAssistantMock.mockReset();
  backupAssistantMock.mockResolvedValue({ ok: true, kind: "cloud" });
  restoreRootBackupMock.mockReset();
  restoreRootBackupMock.mockResolvedValue(undefined);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const writeLockfile = (data: Record<string, unknown>): void => {
  fs.mkdirSync(path.dirname(lockfilePath), { recursive: true });
  fs.writeFileSync(lockfilePath, JSON.stringify(data));
};

const A1_ARCHIVE = "a1-2026-11-28T12-00-00-000Z.tar.gz";

const seedBackupsDir = (): string => {
  const dir = getBackupsDir();
  fs.mkdirSync(dir, { recursive: true });
  // This assistant's plain capture and its kind-stamped CLI capture, another
  // assistant's capture, and a non-archive file — the list answers only the
  // first two.
  for (const name of [
    A1_ARCHIVE,
    "a1-pre-upgrade-2026-11-28T13-00-00-000Z.tar.gz",
    "b2-2026-11-28T12-00-00-000Z.tar.gz",
    "a1-readme.txt",
  ]) {
    fs.writeFileSync(path.join(dir, name), "archive bytes");
    // Writes can share an mtime on the runner. Make the ordering explicit.
    const timestamp = name === A1_ARCHIVE ? 1000 : 2000;
    fs.utimesSync(path.join(dir, name), timestamp, timestamp);
  }
  return dir;
};

describe("the assistants-management operator rows", () => {
  test("the backups list answers the operator's own archives, newest first", async () => {
    writeLockfile({
      assistants: [{ assistantId: "a1", cloud: "local", port: 7830 }],
      activeAssistant: null,
    });
    seedBackupsDir();

    const response = await dispatch("/v1/assistants/a1/backups/");
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = BackupsListBody.parse(await jsonBody(response!));
    expect(body.backups.map((b) => b.snapshot_name)).toEqual([
      "a1-pre-upgrade-2026-11-28T13-00-00-000Z.tar.gz",
      A1_ARCHIVE,
    ]);
    for (const row of body.backups) {
      expect(row.ready_to_use).toBe(true);
      expect(row.backup_type).toBe("point_in_time");
      expect(row.created_at).toBeTruthy();
    }
  });

  test("the backups list reads an empty dir as an empty list", async () => {
    writeLockfile({
      assistants: [{ assistantId: "a1", cloud: "local", port: 7830 }],
      activeAssistant: null,
    });
    fs.mkdirSync(getBackupsDir(), { recursive: true });

    const response = await dispatch("/v1/assistants/a1/backups");
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(BackupsListBody.parse(await jsonBody(response!)).backups).toEqual(
      [],
    );
  });

  test("the backup create row runs the backup operation and names the roots archive", async () => {
    writeLockfile({
      assistants: [{ assistantId: "a1", cloud: "local", port: 7830 }],
      activeAssistant: null,
    });

    backupAssistantMock.mockResolvedValue({
      ok: true,
      kind: "roots",
      path: "/tmp/backups/a1-2026-11-28T12-00-00-000Z.tar.gz",
    });
    const response = await dispatch("/v1/assistants/a1/backups/", "POST");
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(await jsonBody(response!)).toEqual({
      ok: true,
      kind: "roots",
      snapshot_name: "a1-2026-11-28T12-00-00-000Z.tar.gz",
    });

    backupAssistantMock.mockResolvedValue({
      ok: false,
      status: 400,
      error: "Backup for 'custom' must run on its host.",
    });
    const failed = await dispatch("/v1/assistants/a1/backups/", "POST");
    expect(failed).not.toBeNull();
    expect(failed!.status).toBe(400);
    expect(DetailBody.parse(await jsonBody(failed!)).detail).toBe(
      "Backup for 'custom' must run on its host.",
    );
  });

  test("the restore row restores an owned archive and refuses everything else", async () => {
    writeLockfile({
      assistants: [{ assistantId: "a1", cloud: "local", port: 7830 }],
      activeAssistant: null,
    });
    const dir = seedBackupsDir();

    const response = await dispatch(
      `/v1/assistants/a1/backups/${encodeURIComponent(A1_ARCHIVE)}/restore/`,
      "POST",
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(await jsonBody(response!)).toEqual({ ok: true });
    expect(restoreRootBackupMock.mock.calls[0]?.[1]).toBe(
      path.join(dir, A1_ARCHIVE),
    );

    // A traversal spelling and a foreign archive never reach the op.
    for (const snapshot of [
      "..%2Fescape.tar.gz",
      encodeURIComponent("b2-2026-11-28T12-00-00-000Z.tar.gz"),
    ]) {
      const refused = await dispatch(
        `/v1/assistants/a1/backups/${snapshot}/restore`,
        "POST",
      );
      expect(refused).not.toBeNull();
      expect(refused!.status).toBe(404);
    }
    expect(restoreRootBackupMock.mock.calls.length).toBe(1);

    // An op failure comes back structured, not as a throw.
    restoreRootBackupMock.mockRejectedValue(new Error("the gateway refused"));
    const failed = await dispatch(
      `/v1/assistants/a1/backups/${encodeURIComponent(A1_ARCHIVE)}/restore`,
      "POST",
    );
    expect(failed).not.toBeNull();
    expect(failed!.status).toBe(500);
    expect(DetailBody.parse(await jsonBody(failed!)).detail).toBe(
      "the gateway refused",
    );
  });

  test("the admin-access row edits the assistant lockfile entry's field", async () => {
    writeLockfile({
      assistants: [{ assistantId: "a1", cloud: "local", port: 7830 }],
      activeAssistant: null,
    });

    const on = await dispatch(
      "/v1/assistants/a1/admin-access",
      "PATCH",
      JSON.stringify({ enabled: true }),
    );
    expect(on).not.toBeNull();
    expect(on!.status).toBe(200);
    expect(AdminAccessBody.parse(await jsonBody(on!)).enabled).toBe(true);
    expect(
      readLockfile().assistants.find((a) => a.assistantId === "a1")
        ?.allowAdminAccess,
    ).toBe(true);

    const off = await dispatch(
      "/v1/assistants/a1/admin-access",
      "PATCH",
      JSON.stringify({ enabled: false }),
    );
    expect(off).not.toBeNull();
    expect(
      readLockfile().assistants.find((a) => a.assistantId === "a1")
        ?.allowAdminAccess,
    ).toBe(false);

    for (const body of [JSON.stringify({ enabled: "yes" }), "{}"]) {
      const bad = await dispatch(
        "/v1/assistants/a1/admin-access",
        "PATCH",
        body,
      );
      expect(bad).not.toBeNull();
      expect(bad!.status).toBe(400);
    }
  });
});

describe("the list row's admin-access stamp", () => {
  test("the list row carries the lockfile's opt-in for the panel", async () => {
    writeLockfile({
      assistants: [
        {
          assistantId: "a1",
          cloud: "local",
          port: 7830,
          allowAdminAccess: true,
        },
      ],
      activeAssistant: null,
    });

    const response = await dispatch("/v1/assistants/");
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = ListBody.parse(await jsonBody(response!));
    expect(body.assistants[0]?.id).toBe("a1");
    expect(body.assistants[0]?.allow_admin_access).toBe(true);
  });
});
