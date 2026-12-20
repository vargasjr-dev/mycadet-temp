import { broadcastLifecycleStatus } from "./status.js";

// Startup completion determines whether shutdown can drain all tasks.
// Migrations independently gate database access, even after a degraded boot.
let startupComplete = false;
let shuttingDown = false;

export type FailedMigrationDetail = {
  name: string;
  error?: string;
};

export type DeferredMigrationDetail = {
  name: string;
  missing: string[];
};

export type DbMigrationFailureDetails = {
  failedMigrations?: FailedMigrationDetail[];
  deferredMigrations?: DeferredMigrationDetail[];
  validationError?: string;
};

export type DbMigrationReadiness =
  | { state: "ready" }
  | { state: "not_started" | "running" }
  | ({ state: "failed"; error?: string } & DbMigrationFailureDetails);

// CLI commands and workers do not run the daemon's startup sequence.
let dbMigrationReadiness: DbMigrationReadiness | undefined;

export function beginStartup(): void {
  dbMigrationReadiness = { state: "not_started" };
}

/**
 * Operations that must stay answerable while DB migrations are not ready:
 * health/liveness probes and in-memory diagnostics that never touch the ORM.
 *
 * Single source of truth for both transports' migration gates — the HTTP gate
 * (`runtime/http-server.ts`) uses it directly as its exempt endpoint set, and
 * the IPC gate (`ipc/assistant-server.ts`) derives its exempt method set from
 * it (adding the DB-free `$cancel` control method). `health`/`healthz` must
 * remain exempt so the gateway can poll them to observe when migrations
 * finish (see gateway/src/post-assistant-ready.ts). `debug/database` is the
 * in-memory failed-migration report (HTTP path and IPC operationId); it must
 * stay reachable while `/readyz` is red so operators can see which steps
 * threw.
 */
export const DB_MIGRATION_READINESS_EXEMPT_OPERATIONS: ReadonlySet<string> =
  new Set(["health", "healthz", "ps", "debug/database", "debug_database"]);

/**
 * The migration-repair surface: operations additionally allowed while DB
 * migrations are in the terminal FAILED state — and only then, never while
 * they are still running. Rollback repairs a failed migration without racing
 * an active migration runner. Contains both the HTTP endpoint form and the IPC operationId
 * form of each route. Bypasses only the migration gate — route policies
 * (gateway-principal scopes, guardian auth) still apply.
 */
export const DB_MIGRATION_FAILED_STATE_EXEMPT_OPERATIONS: ReadonlySet<string> =
  new Set(["admin/rollback-migrations", "admin_rollbackmigrations_post"]);

/**
 * Whether an operation may proceed despite unready DB migrations: always for
 * the probe/diagnostic exempt set, and additionally for the migration-repair
 * surface when migrations have terminally failed.
 */
export function isDbMigrationGateBypassed(operation: string): boolean {
  if (DB_MIGRATION_READINESS_EXEMPT_OPERATIONS.has(operation)) {
    return true;
  }
  if (dbMigrationReadiness?.state !== "failed") {
    return false;
  }
  return DB_MIGRATION_FAILED_STATE_EXEMPT_OPERATIONS.has(operation);
}

// Workspace migrations also run after a database migration failure.
// Finishing that work must preserve the failure and its repair diagnostics.
export function finishMigrations(): void {
  if (dbMigrationReadiness?.state === "running") {
    dbMigrationReadiness = { state: "ready" };
  }
}

export function setDbMigrating(): void {
  dbMigrationReadiness = { state: "running" };
}

export function setDbMigrationFailed(
  error?: unknown,
  details?: DbMigrationFailureDetails,
): void {
  dbMigrationReadiness = {
    state: "failed",
    ...(error === undefined
      ? {}
      : { error: error instanceof Error ? error.message : String(error) }),
    failedMigrations: details?.failedMigrations ?? [],
    deferredMigrations: details?.deferredMigrations ?? [],
    ...(details?.validationError
      ? { validationError: details.validationError }
      : {}),
  };
}

export function getDbMigrationReadiness(): DbMigrationReadiness {
  return dbMigrationReadiness ?? { state: "ready" };
}

// HTTP and IPC clients still consume ready and reason on unavailable responses.
export function getDbMigrationReport() {
  const migrations = getDbMigrationReadiness();
  if (migrations.state === "ready") {
    return { ...migrations, ready: true };
  }
  return {
    ...migrations,
    ready: false,
    reason: `db_migrations_${migrations.state}`,
  };
}

// One-way latch: once startup completes it stays complete for the process
// lifetime.
export function setStartupComplete(): void {
  startupComplete = true;
  broadcastLifecycleStatus();
}

export function isStartupComplete(): boolean {
  return startupComplete;
}

// The transports can outlive services they dispatch to during the reverse drain.
export function beginShutdown(): void {
  shuttingDown = true;
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function resetReadinessForTest(): void {
  shuttingDown = false;
  dbMigrationReadiness = undefined;
  startupComplete = false;
}
