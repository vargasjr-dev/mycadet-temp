// Standalone tests can run without the preload's pre-migrated fixture.
export async function loadPendingInteractions() {
  const { initializeDb } = await import("../../persistence/db-init.js");
  await initializeDb();
  return import("../../runtime/pending-interactions.js");
}
