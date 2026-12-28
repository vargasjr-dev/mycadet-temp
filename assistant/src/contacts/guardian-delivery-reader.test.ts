/**
 * Tests for the gateway-backed guardian delivery reader.
 *
 * Guardian binding is near-static, so the reader caches behind a minutes-scale
 * TTL, clears event-driven on invalidation, and coalesces concurrent cold-cache
 * reads single-flight. These tests pin the parse contract plus all three cache
 * behaviors (TTL hit, invalidation, single-flight) and the failure-no-poison
 * rule.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

import { useGatewayRequests } from "../__tests__/requests-mock.js";
import {
  __resetGuardianDeliveryCacheForTest,
  anyGuardian,
  getGuardianDelivery,
  getGuardianDeliveryFresh,
  guardianForChannel,
  invalidateGuardianDeliveryCache,
  warmGuardianBindings,
} from "./guardian-delivery-reader.js";

const gateway = useGatewayRequests();

const METHOD = "resolve_guardian_delivery";

const telegramGuardian: GuardianDelivery = {
  channelType: "telegram",
  contactId: "contact-123",
  address: "@guardian",
  status: "active",
};

const emailGuardian: GuardianDelivery = {
  channelType: "email",
  contactId: "contact-456",
  address: "guardian@example.com",
  status: "active",
};

describe("getGuardianDelivery", () => {
  beforeEach(() => {
    __resetGuardianDeliveryCacheForTest();
  });

  test("returns the parsed guardian list", async () => {
    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));

    expect(await getGuardianDelivery()).toEqual([telegramGuardian]);
  });

  test("bounds the IPC read with a short timeout", async () => {
    gateway.on(METHOD, () => new Promise(() => {}));
    expect(await getGuardianDelivery()).toBeNull();
    expect(gateway.callCount(METHOD)).toBe(1);
  }, 4000);

  test("returns null when IPC transport fails (undefined)", async () => {
    gateway.on(METHOD, () => undefined);
    expect(await getGuardianDelivery()).toBeNull();
  });

  test("returns null when the gateway transport fails", async () => {
    gateway.on(METHOD, () => {
      throw new Error("socket exploded");
    });
    expect(await getGuardianDelivery()).toBeNull();
  });

  test("returns null for a malformed response shape", async () => {
    gateway.on(METHOD, () => ({ guardians: "not-an-array" }));
    expect(await getGuardianDelivery()).toBeNull();
  });

  test("two calls within the TTL issue only ONE IPC call (cache hit)", async () => {
    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));

    await getGuardianDelivery();
    await getGuardianDelivery();

    expect(gateway.callCount(METHOD)).toBe(1);
  });

  test("caches per channelTypes filter key", async () => {
    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));

    await getGuardianDelivery();
    await getGuardianDelivery({ channelTypes: ["telegram"] });

    // Distinct keys ("ALL" vs "telegram") miss each other → two IPC calls.
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("invalidateGuardianDeliveryCache() forces the next call to re-fetch", async () => {
    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));

    await getGuardianDelivery();
    invalidateGuardianDeliveryCache();
    await getGuardianDelivery();

    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("a burst of concurrent cold-cache calls issues only ONE IPC call (single-flight)", async () => {
    const { promise, resolve: resolveIpc } = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    gateway.on(METHOD, () => {
      started.resolve();
      return promise;
    });

    const burst = Promise.all([
      getGuardianDelivery(),
      getGuardianDelivery(),
      getGuardianDelivery(),
    ]);
    await started.promise;
    resolveIpc({ guardians: [telegramGuardian] });
    const results = await burst;

    expect(gateway.callCount(METHOD)).toBe(1);
    expect(results).toEqual([
      [telegramGuardian],
      [telegramGuardian],
      [telegramGuardian],
    ]);
  });

  test("an invalidation DURING an in-flight fetch is not masked — the next call re-fetches", async () => {
    const { promise, resolve: resolveIpc } = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    gateway.on(METHOD, () => {
      started.resolve();
      return promise;
    });

    // Start a cold fetch, invalidate before it resolves, then resolve it.
    const inFlight = getGuardianDelivery();
    invalidateGuardianDeliveryCache();
    await started.promise;
    resolveIpc({ guardians: [telegramGuardian] });
    expect(await inFlight).toEqual([telegramGuardian]);

    // The pre-invalidation result must NOT have been cached: the next read
    // issues a fresh IPC rather than serving the now-stale value.
    gateway.on(METHOD, () => ({ guardians: [emailGuardian] }));
    expect(await getGuardianDelivery()).toEqual([emailGuardian]);
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("a failure does NOT poison the cache — the next call retries", async () => {
    gateway.on(METHOD, () => undefined);
    expect(await getGuardianDelivery()).toBeNull();

    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));
    expect(await getGuardianDelivery()).toEqual([telegramGuardian]);
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("fresh read ignores a stale cached entry and re-fetches", async () => {
    // Seed the cache with an empty list (the stale gateway-side view).
    gateway.on(METHOD, () => ({ guardians: [] }));
    expect(await getGuardianDelivery()).toEqual([]);

    // A cached read still serves the stale empty list (no new IPC)...
    expect(await getGuardianDelivery()).toEqual([]);
    expect(gateway.callCount(METHOD)).toBe(1);

    // ...but a fresh read bypasses the cache and sees the now-present guardian.
    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));
    expect(await getGuardianDeliveryFresh()).toEqual([telegramGuardian]);
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("fresh read updates the cache with the fresh result", async () => {
    gateway.on(METHOD, () => ({ guardians: [] }));
    await getGuardianDelivery();

    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));
    await getGuardianDeliveryFresh();

    // A subsequent cached read serves the refreshed value without a new IPC.
    expect(await getGuardianDelivery()).toEqual([telegramGuardian]);
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("getGuardianDeliveryFresh bypasses a stale cached empty list", async () => {
    gateway.on(METHOD, () => ({ guardians: [] }));
    expect(await getGuardianDelivery({ channelTypes: ["telegram"] })).toEqual(
      [],
    );

    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));
    expect(
      await getGuardianDeliveryFresh({ channelTypes: ["telegram"] }),
    ).toEqual([telegramGuardian]);
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("a burst of forceRefresh reads still coalesces single-flight", async () => {
    const { promise, resolve: resolveIpc } = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    gateway.on(METHOD, () => {
      started.resolve();
      return promise;
    });

    const burst = Promise.all([
      getGuardianDeliveryFresh(),
      getGuardianDeliveryFresh(),
      getGuardianDeliveryFresh(),
    ]);
    await started.promise;
    resolveIpc({ guardians: [telegramGuardian] });
    await burst;

    expect(gateway.callCount(METHOD)).toBe(1);
  });

  test("a fresh read does NOT coalesce with an in-flight non-force fetch (issues its own IPC)", async () => {
    // A normal read starts a fetch that will resolve to the pre-write empty
    // list and is still in flight when the fresh read arrives.
    const { promise, resolve: resolveStale } = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    gateway.on(METHOD, () => {
      started.resolve();
      return promise;
    });
    const stale = getGuardianDelivery();
    await started.promise;

    // The gateway-side write lands (not reflected in the in-flight fetch). The
    // fresh read must NOT reuse the stale in-flight promise — it issues its own
    // IPC observing the post-write guardian.
    gateway.on(METHOD, () => ({ guardians: [telegramGuardian] }));
    const fresh = await getGuardianDeliveryFresh();
    expect(fresh).toEqual([telegramGuardian]);

    // Release the stale fetch last; it must not have masked the fresh result.
    resolveStale({ guardians: [] });
    expect(await stale).toEqual([]);
    expect(gateway.callCount(METHOD)).toBe(2);
  });
});

describe("selectors", () => {
  test("guardianForChannel picks the first active match for the type", () => {
    const inactive: GuardianDelivery = {
      ...telegramGuardian,
      contactId: "contact-999",
      status: "revoked",
    };
    const list = [inactive, telegramGuardian, emailGuardian];

    expect(guardianForChannel(list, "telegram")).toBe(telegramGuardian);
    expect(guardianForChannel(list, "email")).toBe(emailGuardian);
    expect(guardianForChannel(list, "phone")).toBeUndefined();
  });

  test("anyGuardian returns the first overall", () => {
    expect(anyGuardian([emailGuardian, telegramGuardian])).toBe(emailGuardian);
    expect(anyGuardian([])).toBeUndefined();
  });
});

describe("warmGuardianBindings", () => {
  test("warms both the cadet-channel key and the unfiltered fallback key", async () => {
    const keys: string[] = [];
    await warmGuardianBindings(async (input) => {
      keys.push(input?.channelTypes?.join(",") ?? "ALL");
      return null;
    });
    // Both keys the sync persona resolvers read — peekGuardianForChannel
    // ("cadet") and the peekAnyGuardian() fallback — must be warmed;
    // warming only the channel key leaves the any-channel fallback cold for
    // guardians bound on non-cadet channels.
    expect(keys.sort()).toEqual(["ALL", "cadet"]);
  });
});
