/**
 * The assistants-management account surface's operator dials: backups,
 * upgrades, and the teleport-style signed-url export, at the serving
 * host's scoped assistant paths — the same spelling the operator api
 * serves and proxies verbatim to the cloud on the operator's own
 * credentials. Authentication never rides in hand-built headers here:
 * the host injects the gateway bearer on the proxied dial and the
 * browser's session cookie covers the cloud-hosted case.
 *
 * Responses are validated with the surface's own schemas at this
 * boundary — the operator api has no generated spec to type them (the
 * doctor panel is the precedent).
 */

import { isDevVersion } from "@mycadet/shared";
import { z } from "zod";

import { toErrorObject } from "@app/utils/api-errors";

import { dial as dialCore } from "@app/lib/dial";

/** A backup snapshot as the table renders it. */
export interface AssistantBackup {
  snapshot_name: string;
  pvc: string;
  created_at: string;
  ready_to_use: boolean;
  backup_type: string;
}

export type ManagementResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: Record<string, unknown> };

const BackupsSchema = z.object({
  backups: z.array(
    z.object({
      snapshot_name: z.string(),
      pvc: z.string().default(""),
      created_at: z.string(),
      ready_to_use: z.boolean(),
      backup_type: z.string().default("point_in_time"),
    }),
  ),
});

const ReleaseSchema = z.object({
  version: z.string(),
  is_stable: z.boolean().optional(),
});
export type ReleaseListItem = z.infer<typeof ReleaseSchema>;

const UpgradeSchema = z.object({
  ok: z.boolean().optional(),
  detail: z.string().optional(),
  version: z.string().optional(),
});

const AssistantRuntimeSchema = z.object({
  current_release_version: z.string().nullish(),
  assistant: z.object({ version: z.string().optional() }).optional(),
});

const SignedUrlSchema = z.object({ url: z.string().url() });

const scoped = (assistantId: string, tail = "") =>
  `/v1/assistants/${encodeURIComponent(assistantId)}${tail}`;

/**
 * Dial the scoped path with the browser's own credentials and shape the
 * outcome as `{ ok, status, data | error }` — the contract the backups
 * table already handles.
 */
async function dial(
  path: string,
  failureMessage: string,
  init?: RequestInit,
): Promise<
  | { ok: true; status: number; data: unknown }
  | { ok: false; status: number; error: Record<string, unknown> }
> {
  const { response, data, detail, networkError } = await dialCore(path, init);
  if (networkError) {
    return {
      ok: false,
      status: 0,
      error: toErrorObject(networkError),
    };
  }
  if (!response?.ok) {
    return {
      ok: false,
      status: response?.status ?? 0,
      error: toErrorObject(
        detail ?? `${failureMessage} (${response?.status ?? 0})`,
        response ?? undefined,
      ),
    };
  }
  return { ok: true, status: response.status, data };
}

export async function listAssistantBackups(
  assistantId: string,
): Promise<ManagementResult<AssistantBackup[]>> {
  const result = await dial(
    scoped(assistantId, "/backups/"),
    "Failed to list assistant backups.",
  );
  if (!result.ok) {
    return result;
  }
  const parsed = BackupsSchema.safeParse(result.data);
  if (!parsed.success) {
    return {
      ok: false,
      status: result.status,
      error: toErrorObject(parsed.error.message, undefined),
    };
  }
  return { ok: true, status: result.status, data: parsed.data.backups };
}

export async function createAssistantBackup(
  assistantId: string,
): Promise<ManagementResult<Record<string, unknown>>> {
  const result = await dial(
    scoped(assistantId, "/backups/"),
    "Failed to create assistant backup.",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    },
  );
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    status: result.status,
    data:
      result.data &&
      typeof result.data === "object" &&
      !Array.isArray(result.data)
        ? (result.data as Record<string, unknown>)
        : {},
  };
}

export async function restoreAssistantBackup(
  assistantId: string,
  backup: AssistantBackup,
): Promise<ManagementResult<Record<string, unknown>>> {
  const result = await dial(
    scoped(
      assistantId,
      `/backups/${encodeURIComponent(backup.snapshot_name)}/restore/`,
    ),
    "Failed to restore assistant backup.",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    },
  );
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    status: result.status,
    data:
      result.data &&
      typeof result.data === "object" &&
      !Array.isArray(result.data)
        ? (result.data as Record<string, unknown>)
        : {},
  };
}

/** One assistant's live health verdict — the entry gateway's runtime
 * health answer (the scoped dial proxies it verbatim): the gateway answers
 * 200 with its runtime vitals and its own "healthy"/"unhealthy" verdict.
 * The marker answers "is the vm up" — a healthy verdict is up; anything
 * else carries the reason. */
export interface AssistantHealth {
  ok: boolean;
  /** The gateway's own version stamp, when it serves one. */
  version?: string;
  /** Why the verdict is not healthy — the body's reason or its status. */
  detail?: string;
  checkedAt: string;
}

const HealthSchema = z.object({
  status: z.string(),
  timestamp: z.string(),
  version: z.string().optional(),
  reason: z.string().optional(),
});

export async function getAssistantHealth(
  assistantId: string,
): Promise<ManagementResult<AssistantHealth>> {
  const result = await dial(
    scoped(assistantId, "/health"),
    "Failed to load assistant health.",
  );
  if (!result.ok) {
    return result;
  }
  const parsed = HealthSchema.safeParse(result.data);
  if (!parsed.success) {
    return {
      ok: false,
      status: result.status,
      error: toErrorObject(parsed.error.message, undefined),
    };
  }
  const { status, timestamp, version, reason } = parsed.data;
  const healthy = status === "healthy";
  return {
    ok: true,
    status: result.status,
    data: {
      ok: healthy,
      version,
      detail: healthy
        ? undefined
        : (reason ?? `The gateway reports "${status}".`),
      checkedAt: timestamp,
    },
  };
}

export async function fetchRuntimeVersion(
  assistantId: string,
): Promise<string | null> {
  const result = await dial(
    scoped(assistantId, "/"),
    "Failed to read the assistant.",
  );
  if (!result.ok) {
    throw new Error(`The assistant read failed (${result.status})`);
  }
  const detail = AssistantRuntimeSchema.parse(result.data);
  return detail.assistant?.version ?? detail.current_release_version ?? null;
}

export async function fetchReleases(dev: boolean): Promise<ReleaseListItem[]> {
  const query = dev ? "?channel=preview&limit=100" : "?channel=stable";
  const result = await dial(
    `/v1/releases/${query}`,
    "Failed to load releases.",
  );
  if (!result.ok) {
    throw new Error(`The releases read failed (${result.status})`);
  }
  return z.array(ReleaseSchema).parse(result.data);
}

export function latestReleaseForRuntime(
  releases: ReleaseListItem[],
  runtimeVersion: string,
): ReleaseListItem | undefined {
  const dev = isDevVersion(runtimeVersion);
  let latest: { release: ReleaseListItem; version: ParsedSemver } | undefined;
  for (const release of releases) {
    const version = parseSemver(release.version);
    if (
      !version ||
      (dev
        ? !isDevVersion(release.version)
        : version.pre !== null || release.is_stable === false)
    ) {
      continue;
    }
    if (!latest || compareParsed(version, latest.version) > 0) {
      latest = { release, version };
    }
  }
  return latest?.release;
}

export async function createUpgrade(assistantId: string, version: string) {
  const result = await dial(
    scoped(assistantId, "/upgrade/"),
    "Failed to update the assistant.",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    },
  );
  if (!result.ok) {
    throw new Error(`The upgrade dial failed (${result.status})`);
  }
  const parsed = UpgradeSchema.parse(result.data);
  if (parsed.ok === false) {
    throw new Error("The assistant refused the update.");
  }
  return parsed;
}

export function restartAssistant(assistantId: string) {
  return dial(
    scoped(assistantId, "/restart/"),
    "Failed to restart the assistant.",
    {
      method: "POST",
    },
  );
}

/**
 * The teleport signed-url dial rides the operator api's host-served row
 * (`POST /v1/assistants/{id}/migrations/signed-url/`): the hop to the
 * cloud happens on the operator's own credentials, so the browser never
 * needs a cloud session to export a backup.
 */
export async function requestSignedDownloadUrl(
  assistantId: string,
  bundleKey: string,
  _runtimeVersion: string | undefined,
  downloadFilename?: string,
): Promise<string> {
  const response = await fetch(scoped(assistantId, "/migrations/signed-url/"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      operation: "download",
      bundle_key: bundleKey,
      download_filename: downloadFilename,
    }),
  });
  if (!response.ok) {
    const detail = await response
      .json()
      .then((body) => (body as { detail?: unknown }).detail)
      .catch(() => null);
    throw new Error(
      typeof detail === "string"
        ? detail
        : `The signed-url dial failed (${response.status})`,
    );
  }
  return SignedUrlSchema.parse(await response.json()).url;
}

export function exportBundleFilename(label: string, date: Date): string {
  const safeLabel = label
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return `${safeLabel || "assistant"}-${date.toISOString().slice(0, 10)}.tar.gz`;
}

// ---------------------------------------------------------------------------
// Semver — the upgrades panel's "is there an upgrade?" comparison. The
// operator api has no generated spec, so the parser lives at this boundary
// instead of a shared util.
// ---------------------------------------------------------------------------

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

export function parseSemver(v: string): ParsedSemver | null {
  const stripped = v.replace(/^[vV]/, "");
  const [core, ...rest] = stripped.split("-");
  const pre = rest.length > 0 ? rest.join("-") : null;
  const match = (core ?? "").match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
  };
}

export function comparePreRelease(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ai = pa[i];
    const bi = pb[i];
    if (ai === undefined) {
      return -1;
    }
    if (bi === undefined) {
      return 1;
    }
    const aIsNum = /^\d+$/.test(ai);
    const bIsNum = /^\d+$/.test(bi);
    if (aIsNum && bIsNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) {
        return diff;
      }
    } else if (aIsNum !== bIsNum) {
      return aIsNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function compareParsed(a: ParsedSemver, b: ParsedSemver): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) {
      return a[key] - b[key];
    }
  }
  if (a.pre === null && b.pre === null) {
    return 0;
  }
  if (a.pre === null) {
    return 1;
  }
  if (b.pre === null) {
    return -1;
  }
  return comparePreRelease(a.pre, b.pre);
}

const AdminAccessSchema = z.object({ enabled: z.boolean() });

/**
 * Read the assistant's admin-access flag — whether the assistant's data
 * may ride the cloud's internal-admin seam (log downloads today). A
 * self-hosted assistant has no such flag: the 404 reads as `null`.
 */

export async function setAssistantAdminAccess(
  assistantId: string,
  enabled: boolean,
): Promise<ManagementResult<boolean>> {
  const result = await dial(
    scoped(assistantId, "/admin-access/"),
    "Failed to update assistant admin access.",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    },
  );
  if (!result.ok) {
    return result;
  }
  const parsed = AdminAccessSchema.safeParse(result.data);
  if (!parsed.success) {
    return {
      ok: false,
      status: result.status,
      error: toErrorObject(parsed.error.message, undefined),
    };
  }
  return { ok: true, status: result.status, data: parsed.data.enabled };
}
