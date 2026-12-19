/**
 * Per-store configuration for the optimistic lifecycle transforms.
 *
 * @typeParam Entry - the store's entry record.
 * @typeParam Status - the store's status union.
 */
export interface OptimisticLifecycleConfig<Entry, Status> {
  /** Read an entry's current status. */
  getStatus: (entry: Entry) => Status;
  /** Whether a status is active (non-terminal) and thus cancelable. */
  isActive: (status: Status) => boolean;
  /** The status an optimistic cancel transitions an active entry to. */
  cancelledStatus: Status;
  /**
   * Apply the cancel mutation, producing the optimistically-cancelled entry.
   * Stores set their own terminal fields here (e.g. `completedAt`).
   */
  applyCancel: (entry: Entry) => Entry;
  /**
   * Apply the restore mutation, reverting an optimistically-cancelled entry to
   * `prev`. Stores clear their own terminal fields here.
   */
  applyRestore: (entry: Entry, prev: Status) => Entry;
  /**
   * Apply the retire mutation, settling a still-active entry the daemon no
   * longer reports. Stores set their own terminal fields here (e.g. a
   * `daemon_restarted` stop reason).
   */
  applyRetire: (entry: Entry) => Entry;
  isSettled?: (entry: Entry) => boolean;
}

/**
 * Optimistically cancel an active entry. Returns the cancelled entry, or `null`
 * when there is no change (unknown or already-terminal entry).
 */
export function optimisticCancel<Entry, Status>(
  entry: Entry | undefined,
  config: OptimisticLifecycleConfig<Entry, Status>,
): Entry | null {
  if (!entry || !config.isActive(config.getStatus(entry))) {
    return null;
  }
  return config.applyCancel(entry);
}

export function optimisticRestore<Entry, Status>(
  entry: Entry | undefined,
  prev: Status,
  config: OptimisticLifecycleConfig<Entry, Status>,
): Entry | null {
  if (
    !entry ||
    config.getStatus(entry) !== config.cancelledStatus ||
    config.isSettled?.(entry)
  ) {
    return null;
  }
  return config.applyRestore(entry, prev);
}

/**
 * Retire an active entry the daemon snapshot dropped. Returns the retired
 * entry, or `null` when there is no change (already-terminal entry). Callers
 * own the selection of WHICH entries to feed in (e.g. an id list, or filtering
 * `byId` against an active/known snapshot).
 */
export function optimisticRetire<Entry, Status>(
  entry: Entry | undefined,
  config: OptimisticLifecycleConfig<Entry, Status>,
): Entry | null {
  if (!entry || !config.isActive(config.getStatus(entry))) {
    return null;
  }
  return config.applyRetire(entry);
}
