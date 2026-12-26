import { afterAll, beforeAll, beforeEach } from "bun:test";

import { getDb } from "../../persistence/db-connection.js";
import { acpSessionHistory } from "../../persistence/schema/acp.js";
export function useAcpQueryLimits() {
  const capturedLimits: number[] = [];

  // `.limit()` lives on the SQLiteSelect prototype and mutates/returns `this`.
  // Patch it once on the prototype so the spy survives across query chains, and
  // restore in `afterAll` so other suites see the unpatched builder.
  const selectProto = Object.getPrototypeOf(
    getDb().select().from(acpSessionHistory),
  );
  const originalLimit = selectProto.limit;
  beforeAll(() => {
    selectProto.limit = function patchedLimit(this: unknown, n: number) {
      capturedLimits.push(n);
      return originalLimit.call(this, n);
    };
  });
  afterAll(() => {
    selectProto.limit = originalLimit;
  });
  beforeEach(() => {
    capturedLimits.length = 0;
  });
  return capturedLimits;
}
