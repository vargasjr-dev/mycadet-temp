/**
 * Holds the assistant DB connection singletons and their close callbacks.
 *
 * Four connections live here under the same `globalThis.cadetAssistant`
 * namespace, keyed by slot: the `main` daemon connection, the `logs`
 * connection (`assistant-logs.db`), the `memory` connection
 * (`assistant-memory.db`), and the `telemetry` connection
 * (`assistant-telemetry.db`). Each is opened lazily by `db-connection.ts`.
 *
 * Lives in its own module (rather than alongside the resolvers in
 * `db-connection.ts`) so test code can reset the singletons without
 * importing `db-connection.ts` — which transitively pulls
 * `drizzle-orm/bun-sqlite`. Stdlib-only by design: this file must remain
 * safe to import from the test preload's load-time chain, where a broken
 * `node_modules` symlink has historically tripped the env override
 * (see DB ghost #3, /workspace/journal/2026-05-25-db-ghost-3-recovery.md).
 *
 * State is held on `globalThis.cadetAssistant.dbSingletons` so test
 * helpers in `__tests__/` can read/write it WITHOUT importing this
 * module. Both sides reference the shared ambient `CadetDbSlots` type
 * (declared in `src/mycadet-namespace.d.ts`), which types the
 * slot without adding a runtime import between them. See
 * `__tests__/db-test-helpers.ts` for the test-side reader.
 *
 * Consumers:
 *   - `db-connection.ts` (opens/owns the connections)
 *   - production callers that need to close the active connections
 *     (migration routes, vbundle import, backup/restore, daemon shutdown)
 *   - `__tests__/db-test-helpers.ts` (per-test reset, via globalThis)
 */

/**
 * Which connection a slot holds. The canonical union is the ambient
 * `CadetDbSlotKey` (see `src/mycadet-namespace.d.ts`); this
 * re-export is the DB layer's public name for it.
 */
import type { DrizzleDb } from "./db-connection.js";

export type DbSlotKey = CadetDbSlotKey;

function emptySlot(): CadetDbSlot {
  return { db: null, closer: null };
}

function slots(): CadetDbSlots {
  const ns = (globalThis.cadetAssistant ??= {});
  return (ns.dbSingletons ??= {
    main: emptySlot(),
    "main-readonly": emptySlot(),
    logs: emptySlot(),
    memory: emptySlot(),
    telemetry: emptySlot(),
  });
}

function slot(key: DbSlotKey): CadetDbSlot {
  return slots()[key];
}

/** Read the current singleton for `key`. `null` means not yet opened. */
export function getStoredDb(key: DbSlotKey): DrizzleDb | null {
  return slot(key).db;
}

/** Simulate a dedicated connection that could not be opened. */
export function setDbUnavailableForTesting(key: DbSlotKey): void {
  clearStoredDb(key);
  slot(key).unavailableForTest = true;
}

export function isDbUnavailableForTesting(key: DbSlotKey): boolean {
  return slot(key).unavailableForTest === true;
}

/**
 * Store a freshly-opened connection and the closer to run on
 * `clearStoredDb(key)`. The closer must be self-contained — it is invoked
 * inside a try/catch, so partial failures are swallowed (best-effort
 * close on shutdown / restore paths).
 */
export function setStoredDb(
  key: DbSlotKey,
  newDb: DrizzleDb,
  close: () => void,
): void {
  const s = slot(key);
  s.db = newDb;
  delete s.unavailableForTest;
  s.closer = close;
}

/**
 * Close the active connection for `key` (if any) via the stored closer,
 * then drop both. Idempotent: safe to call when no connection is stored.
 */
export function clearStoredDb(key: DbSlotKey): void {
  const s = slot(key);
  if (s.closer) {
    try {
      s.closer();
    } catch {
      /* best-effort close */
    }
  }
  s.db = null;
  delete s.unavailableForTest;
  s.closer = null;
}
