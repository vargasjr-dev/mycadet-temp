import { afterAll, afterEach, beforeEach } from "bun:test";

/** Restore missing keys by deleting them. Assigning undefined would set the string "undefined". */
export function saveEnv(...names: string[]): () => void {
  const saved = names.map((name) => [name, process.env[name]] as const);
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
}

/** Apply at module load so even imports that read configuration see the fixture. */
export function useSuiteEnv(name: string, value: string | undefined): void {
  afterAll(saveEnv(name));
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/** Keep the incoming values during setup, including the preloaded workspace. */
export function preserveTestEnv(...names: string[]): void {
  let restore: () => void;
  beforeEach(() => {
    restore = saveEnv(...names);
  });
  afterEach(() => restore());
}

/** Start each test with these variables unset and restore the caller's values afterward. */
export function useTestEnv(...names: string[]): void {
  preserveTestEnv(...names);
  beforeEach(() => {
    for (const name of names) {
      delete process.env[name];
    }
  });
}
