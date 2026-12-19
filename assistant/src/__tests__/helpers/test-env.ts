import { afterEach, beforeEach } from "bun:test";

/** Start each test with these variables unset and restore the caller's values afterward. */
export function useTestEnv(...names: string[]): void {
  for (const name of names) {
    let saved: string | undefined;
    beforeEach(() => {
      saved = process.env[name];
      delete process.env[name];
    });
    afterEach(() => {
      if (saved === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved;
      }
    });
  }
}
