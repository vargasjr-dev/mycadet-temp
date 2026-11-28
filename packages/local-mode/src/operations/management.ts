import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { z } from "zod";

import { getBackupsDir } from "../backup-ops";
import { saveLockfileAssistant } from "../lockfile";
import { backupAssistant } from "./backup";
import { restoreRootBackup } from "../root-backup";
import type { OperatorRequest } from "./routes";

const AdminAccessBodySchema = z.object({ enabled: z.boolean() });

/** Whether a thrown fs error is the path-missing kind. */
function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/**
 * The assistants-management account surface's rows: the operator layer's
 * own backups machinery and the admin-access opt-in, served from this
 * machine the way `cadet backup`/`cadet restore` serve them headlessly.
 * Health needs no row here — the scoped catch-all already proxies the
 * entry gateway's runtime-health answer verbatim, and the frontend reads
 * that shape.
 */

/**
 * Matches the archive filenames the operator's own machinery writes for
 * exactly `assistantId`: the plain `<assistantId>-<timestamp>.tar.gz` a
 * root backup mints (`newRootBackupPath`) and the CLI's kind-stamped
 * `<assistantId>-<kind>-<timestamp>.tar.gz`. The timestamp anchors the
 * tail in full, so an id that is a prefix of another's (`alpha` vs
 * `alpha-prod`) never matches the other's files.
 */
function assistantArchivePattern(assistantId: string): RegExp {
  const escaped = assistantId.replace(/[.*+?${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escaped}-(?:[a-z0-9-]+-)?\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.tar\\.gz$`,
  );
}

/**
 * The assistant's roots archives under the backups dir, newest first —
 * the table's rows. A missing backups dir is an empty list, not an error;
 * every archive this CLI wrote restores (`ready_to_use` — the capture
 * completes under the root-operation lock or not at all).
 */
export async function runAssistantBackupsListRoute(
  request: OperatorRequest,
): Promise<Response | null> {
  const entry = request.assistant;
  if (!entry) {
    return null;
  }
  const backupsDir = getBackupsDir();
  const pattern = assistantArchivePattern(entry.assistantId);
  const backups: {
    snapshot_name: string;
    created_at: string;
    ready_to_use: boolean;
    backup_type: "point_in_time";
  }[] = [];
  let names: string[];
  try {
    names = readdirSync(backupsDir);
  } catch (err) {
    if (isEnoent(err)) {
      names = [];
    } else {
      throw err;
    }
  }
  for (const name of names) {
    if (!pattern.test(name)) {
      continue;
    }
    let createdAt: string;
    try {
      createdAt = statSync(join(backupsDir, name)).mtime.toISOString();
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
      continue;
    }
    backups.push({
      snapshot_name: name,
      created_at: createdAt,
      ready_to_use: true,
      backup_type: "point_in_time",
    });
  }
  backups.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return Response.json({ backups });
}

/**
 * Capture a fresh backup: the same remote -> method op `cadet backup`
 * runs — the cloud leg requests a managed snapshot, the local and docker
 * legs capture the on-machine roots under the root-operation lock.
 */
export async function runAssistantBackupCreateRoute(
  request: OperatorRequest,
): Promise<Response | null> {
  const entry = request.assistant;
  if (!entry) {
    return null;
  }
  const result = await backupAssistant(entry);
  if (!result.ok) {
    return Response.json({ detail: result.error }, { status: result.status });
  }
  return Response.json({
    ok: true,
    kind: result.kind,
    // The roots legs know the archive they wrote; the cloud leg's
    // snapshot name is the cloud platform's to mint.
    ...(result.kind === "roots"
      ? { snapshot_name: basename(result.path) }
      : {}),
  });
}

/**
 * Restore one of the operator's own archives into the assistant: the
 * roots restore under the root-operation lock (services stopped and
 * restarted by the op itself).
 */
export async function runAssistantBackupRestoreRoute(
  request: OperatorRequest,
): Promise<Response | null> {
  const entry = request.assistant;
  if (!entry) {
    return null;
  }
  const withoutQuery = (request.path ?? "").split("?")[0] ?? "";
  const match = /\/backups\/([^\/?#]+)\/restore\/?$/.exec(withoutQuery);
  const snapshot = match?.[1] ? decodeURIComponent(match[1]) : "";
  // The snapshot names a file under the backups dir — a plain archive
  // filename this operator wrote, never a path: traversal and absolute
  // spellings die on the pattern.
  if (!assistantArchivePattern(entry.assistantId).test(snapshot)) {
    return Response.json(
      { detail: "Unknown backup snapshot." },
      { status: 404 },
    );
  }
  const file = join(getBackupsDir(), snapshot);
  if (!existsSync(file)) {
    return Response.json(
      { detail: "Unknown backup snapshot." },
      { status: 404 },
    );
  }
  try {
    const recoveryPath = await restoreRootBackup(entry, file);
    return Response.json({
      ok: true,
      ...(recoveryPath ? { recovery_path: recoveryPath } : {}),
    });
  } catch (error) {
    return Response.json(
      { detail: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}

/**
 * The admin-access opt-in: a field on the assistant's lockfile entry —
 * the owner's consent that makes a down cadet debuggable through the
 * cloud's internal-admin seam. The toggle writes through here; absent
 * reads as not opted in.
 */
export async function runAssistantAdminAccessRoute(
  request: OperatorRequest,
): Promise<Response | null> {
  const entry = request.assistant;
  if (!entry) {
    return null;
  }
  let body: unknown;
  try {
    body = request.body ? await new Response(request.body).json() : null;
  } catch {
    return Response.json({ detail: "Invalid JSON body." }, { status: 400 });
  }
  const parsed = AdminAccessBodySchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { detail: "Expected an { enabled: boolean } body." },
      { status: 400 },
    );
  }
  saveLockfileAssistant({
    assistantId: entry.assistantId,
    allowAdminAccess: parsed.data.enabled,
  });
  return Response.json({ enabled: parsed.data.enabled });
}
