/**
 * Unit tests for the daemon guardian-contact reader.
 *
 * `getGuardianContactIds` relays to the gateway IPC method
 * `get_guardian_contact` via `ipcCallPersistent`, caches the result with a
 * short TTL, and FAIL-SOFTS to an empty set (no throw) on IPC error.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useGatewayRequests } from "../__tests__/requests-mock.js";

const gateway = useGatewayRequests();

const { getGuardianContactIds, invalidateGuardianContactCache } =
  await import("./guardian-contact-reader.js");

beforeEach(() => {
  gateway.on("get_guardian_contact", { ok: true, guardianIds: [] });
  // Clear any cache carried over from a prior test.
  invalidateGuardianContactCache();
});

describe("getGuardianContactIds", () => {
  test("returns the guardian id set from the gateway IPC", async () => {
    gateway.on("get_guardian_contact", { ok: true, guardianIds: ["g1"] });

    const ids = await getGuardianContactIds();

    expect([...ids]).toEqual(["g1"]);
    expect(gateway.calls()).toEqual([
      { method: "get_guardian_contact", params: {} },
    ]);
  });

  test("caches within the TTL (second call does not re-invoke the IPC)", async () => {
    gateway.on("get_guardian_contact", { ok: true, guardianIds: ["g1"] });

    const first = await getGuardianContactIds();
    const second = await getGuardianContactIds();

    expect([...first]).toEqual(["g1"]);
    expect([...second]).toEqual(["g1"]);
    expect(gateway.calls()).toHaveLength(1);
  });

  test("fail-softs to an empty set on IPC error (no throw)", async () => {
    gateway.on("get_guardian_contact", new Error("gateway down"));

    const ids = await getGuardianContactIds();

    expect([...ids]).toEqual([]);
  });

  test("does not cache a failed read (retries on the next call)", async () => {
    gateway.on("get_guardian_contact", new Error("gateway down"));
    await getGuardianContactIds();

    gateway.on("get_guardian_contact", { ok: true, guardianIds: ["g1"] });
    const ids = await getGuardianContactIds();

    expect([...ids]).toEqual(["g1"]);
    expect(gateway.calls()).toHaveLength(2);
  });

  test("invalidating the cache forces a re-fetch", async () => {
    gateway.on("get_guardian_contact", { ok: true, guardianIds: ["g1"] });
    await getGuardianContactIds();
    invalidateGuardianContactCache();
    await getGuardianContactIds();

    expect(gateway.calls()).toHaveLength(2);
  });
});
