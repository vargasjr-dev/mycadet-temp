import { expect, test } from "bun:test";

import { serveCloudOperator } from "./cloud";

test("a competing worker never creates a listener", async () => {
  let started = false;
  const session = {
    on() {},
    async connect() {},
    async query(sql: string) {
      expect(sql).toContain("pg_try_advisory_lock");
      return { rows: [{ acquired: false }] };
    },
  };
  await expect(
    serveCloudOperator(session, async () => {
      started = true;
      throw new Error("unexpected listener");
    }),
  ).rejects.toThrow("Another Operator owns this database");
  expect(started).toBe(false);
});
