/**
 * Tests for the gateway-backed guardian delivery reader.
 *
 * Guardian binding is near-static, so the reader caches behind a minutes-scale
 * TTL, clears event-driven on invalidation, and coalesces concurrent cold-cache
 * reads single-flight. These tests pin the parse contract plus all three cache
 * behaviors (TTL hit, invalidation, single-flight) and the failure-no-poison
 * rule.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

// ── Controllable IPC mock ────────────────────────────────────────────────────

type IpcHandler = (params?: Record<string, unknown>) => unknown;

const ipcHandlers = new Map<string, IpcHandler>();
const ipcCallLog: Array<{
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}> = [];

mock.module("../ipc/gateway-client.js", () => ({
  ipcCall: async (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => {
    ipcCallLog.push({ method, params, timeoutMs });
    const handler = ipcHandlers.get(method);
    return handler ? handler(params) : undefined;
  },
  ipcCallPersistent: async () => undefined,
  resetPersistentClient: () => {},
}));

import { resolveActorTrust } from "../runtime/actor-trust-resolver.js";
import {
  findLocalGuardianPrincipalId,
  findLocalGuardianPrincipalIdFromStore,
} from "../runtime/local-actor-identity.js";
import {
  __resetGuardianDeliveryCacheForTest,
  anyGuardian,
  getGuardianDelivery,
  getGuardianDeliveryFresh,
  guardianForChannel,
  invalidateGuardianDeliveryCache,
  warmGuardianBindings,
} from "./guardian-delivery-reader.js";
import { peekCachedGuardianDelivery } from "./guardian-delivery-reader.js";

const METHOD = "resolve_guardian_delivery";

function countCalls(method: string): number {
  return ipcCallLog.filter((c) => c.method === method).length;
}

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
    ipcHandlers.clear();
    ipcCallLog.length = 0;
  });

  test("returns the parsed guardian list", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));

    expect(await getGuardianDelivery()).toEqual([telegramGuardian]);
  });

  test("bounds the IPC read with a short timeout", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [] }));

    await getGuardianDelivery();

    const call = ipcCallLog.find((c) => c.method === METHOD);
    expect(call?.timeoutMs).toBe(2_000);
  });

  test("returns null when IPC transport fails (undefined)", async () => {
    ipcHandlers.set(METHOD, () => undefined);
    expect(await getGuardianDelivery()).toBeNull();
  });

  test("returns null when the IPC call throws", async () => {
    ipcHandlers.set(METHOD, () => {
      throw new Error("socket exploded");
    });
    expect(await getGuardianDelivery()).toBeNull();
  });

  test("returns null for a malformed response shape", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: "not-an-array" }));
    expect(await getGuardianDelivery()).toBeNull();
  });

  test("two calls within the TTL issue only ONE IPC call (cache hit)", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));

    await getGuardianDelivery();
    await getGuardianDelivery();

    expect(countCalls(METHOD)).toBe(1);
  });

  test("caches per channelTypes filter key", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));

    await getGuardianDelivery();
    await getGuardianDelivery({ channelTypes: ["telegram"] });

    // Distinct keys ("ALL" vs "telegram") miss each other → two IPC calls.
    expect(countCalls(METHOD)).toBe(2);
  });

  test("invalidateGuardianDeliveryCache() forces the next call to re-fetch", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));

    await getGuardianDelivery();
    invalidateGuardianDeliveryCache();
    await getGuardianDelivery();

    expect(countCalls(METHOD)).toBe(2);
  });

  test("a burst of concurrent cold-cache calls issues only ONE IPC call (single-flight)", async () => {
    let resolveIpc: ((value: unknown) => void) | undefined;
    ipcHandlers.set(
      METHOD,
      () =>
        new Promise((resolve) => {
          resolveIpc = resolve;
        }),
    );

    const burst = Promise.all([
      getGuardianDelivery(),
      getGuardianDelivery(),
      getGuardianDelivery(),
    ]);
    resolveIpc?.({ guardians: [telegramGuardian] });
    const results = await burst;

    expect(countCalls(METHOD)).toBe(1);
    expect(results).toEqual([
      [telegramGuardian],
      [telegramGuardian],
      [telegramGuardian],
    ]);
  });

  test("an invalidation DURING an in-flight fetch is not masked — the next call re-fetches", async () => {
    let resolveIpc: ((value: unknown) => void) | undefined;
    ipcHandlers.set(
      METHOD,
      () =>
        new Promise((resolve) => {
          resolveIpc = resolve;
        }),
    );

    // Start a cold fetch, invalidate before it resolves, then resolve it.
    const inFlight = getGuardianDelivery();
    invalidateGuardianDeliveryCache();
    resolveIpc?.({ guardians: [telegramGuardian] });
    expect(await inFlight).toEqual([telegramGuardian]);

    // The pre-invalidation result must NOT have been cached: the next read
    // issues a fresh IPC rather than serving the now-stale value.
    ipcHandlers.set(METHOD, () => ({ guardians: [emailGuardian] }));
    expect(await getGuardianDelivery()).toEqual([emailGuardian]);
    expect(countCalls(METHOD)).toBe(2);
  });

  test("a failure does NOT poison the cache — the next call retries", async () => {
    ipcHandlers.set(METHOD, () => undefined);
    expect(await getGuardianDelivery()).toBeNull();

    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));
    expect(await getGuardianDelivery()).toEqual([telegramGuardian]);
    expect(countCalls(METHOD)).toBe(2);
  });

  test("fresh read ignores a stale cached entry and re-fetches", async () => {
    // Seed the cache with an empty list (the stale gateway-side view).
    ipcHandlers.set(METHOD, () => ({ guardians: [] }));
    expect(await getGuardianDelivery()).toEqual([]);

    // A cached read still serves the stale empty list (no new IPC)...
    expect(await getGuardianDelivery()).toEqual([]);
    expect(countCalls(METHOD)).toBe(1);

    // ...but a fresh read bypasses the cache and sees the now-present guardian.
    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));
    expect(await getGuardianDeliveryFresh()).toEqual([telegramGuardian]);
    expect(countCalls(METHOD)).toBe(2);
  });

  test("fresh read updates the cache with the fresh result", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [] }));
    await getGuardianDelivery();

    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));
    await getGuardianDeliveryFresh();

    // A subsequent cached read serves the refreshed value without a new IPC.
    expect(await getGuardianDelivery()).toEqual([telegramGuardian]);
    expect(countCalls(METHOD)).toBe(2);
  });

  test("getGuardianDeliveryFresh bypasses a stale cached empty list", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [] }));
    expect(await getGuardianDelivery({ channelTypes: ["telegram"] })).toEqual(
      [],
    );

    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));
    expect(
      await getGuardianDeliveryFresh({ channelTypes: ["telegram"] }),
    ).toEqual([telegramGuardian]);
    expect(countCalls(METHOD)).toBe(2);
  });

  test("a burst of forceRefresh reads still coalesces single-flight", async () => {
    let resolveIpc: ((value: unknown) => void) | undefined;
    ipcHandlers.set(
      METHOD,
      () =>
        new Promise((resolve) => {
          resolveIpc = resolve;
        }),
    );

    const burst = Promise.all([
      getGuardianDeliveryFresh(),
      getGuardianDeliveryFresh(),
      getGuardianDeliveryFresh(),
    ]);
    resolveIpc?.({ guardians: [telegramGuardian] });
    await burst;

    expect(countCalls(METHOD)).toBe(1);
  });

  test("a fresh read does NOT coalesce with an in-flight non-force fetch (issues its own IPC)", async () => {
    // A normal read starts a fetch that will resolve to the pre-write empty
    // list and is still in flight when the fresh read arrives.
    let resolveStale: ((value: unknown) => void) | undefined;
    ipcHandlers.set(
      METHOD,
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    );
    const stale = getGuardianDelivery();

    // The gateway-side write lands (not reflected in the in-flight fetch). The
    // fresh read must NOT reuse the stale in-flight promise — it issues its own
    // IPC observing the post-write guardian.
    ipcHandlers.set(METHOD, () => ({ guardians: [telegramGuardian] }));
    const fresh = await getGuardianDeliveryFresh();
    expect(fresh).toEqual([telegramGuardian]);

    // Release the stale fetch last; it must not have masked the fresh result.
    resolveStale?.({ guardians: [] });
    expect(await stale).toEqual([]);
    expect(countCalls(METHOD)).toBe(2);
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

/**
 * Regression: the SSE subscribe path must resolve the actor principal from the
 * SAME guardian source as the send/result routes.
 *
 * The send/result routes resolve the actor principal via the async
 * `findLocalGuardianPrincipalId`. The SSE eager-subscribe path cannot await and
 * uses the sync `findLocalGuardianPrincipalIdFromStore`. Both read the
 * gateway-owned guardian binding — async via the cached IPC read, sync via the
 * IO-free cache snapshot — so the event hub registers the SSE client under the
 * SAME principal the turn/result paths use; otherwise targeted result
 * submissions 403.
 *
 * These tests pin the invariant by priming the gateway-delivery cache and
 * asserting both resolvers agree; and that a cold cache yields no principal.
 */

// ── Controllable IPC mock (drives the gateway-delivery cache) ────────────────

let ipcGuardians: GuardianDelivery[] = [];

const gatewayCadetGuardian: GuardianDelivery = {
  channelType: "cadet",
  contactId: "contact-gw",
  principalId: "guardian-from-gateway",
  address: "cadet:self",
  status: "active",
};

describe("SSE actor principal resolves from the same guardian source as send/result routes", () => {
  beforeEach(() => {
    ipcHandlers.set(METHOD, () => ({ guardians: ipcGuardians }));
    __resetGuardianDeliveryCacheForTest();
    ipcGuardians = [];
  });

  afterEach(() => {
    ipcHandlers.delete(METHOD);
  });

  test("warm gateway cache: sync (SSE) and async (send/result) resolve the SAME principal", async () => {
    ipcGuardians = [gatewayCadetGuardian];

    // Prime the cache the way the async hot paths do.
    const asyncPrincipalId = await findLocalGuardianPrincipalId();
    expect(asyncPrincipalId).toBe("guardian-from-gateway");

    // SSE's sync resolver reads the same cached gateway snapshot — so the
    // principals match and host-proxy targeting works.
    expect(findLocalGuardianPrincipalIdFromStore()).toBe(asyncPrincipalId);
  });

  test("cold cache: sync resolver returns undefined", () => {
    expect(findLocalGuardianPrincipalIdFromStore()).toBeUndefined();
  });

  test("warm gateway cache primes via the cadet-filtered read the async path uses", async () => {
    ipcGuardians = [gatewayCadetGuardian];

    // The async path filters by channelType cadet; the sync peek must read
    // the same cache key, not the unfiltered "ALL" entry.
    await getGuardianDelivery({ channelTypes: ["cadet"] });

    expect(findLocalGuardianPrincipalIdFromStore()).toBe(
      "guardian-from-gateway",
    );
  });
});

/**
 * Cold-cache guardian classification regression.
 *
 * The sync trust resolver (`resolveActorTrust`) reads the IO-free guardian-
 * delivery cache snapshot (`peekCachedGuardianDelivery`) keyed per channel
 * filter. On a cold process only `cadet` is warmed at daemon startup, so
 * other channel keys stay empty until some async read warms that exact key —
 * a cold snapshot classifies `unknown`, and gateway-side binding writes don't
 * invalidate the daemon cache, so only `getGuardianDeliveryFresh` bypasses a
 * stale empty snapshot before the TTL.
 *
 * This test drives the REAL guardian-delivery reader cache (mocking only the
 * gateway `ipcCall`) so the cold→warm transition is exercised end to end.
 */

const GUARDIAN_PHONE = "+15550100";

// Gateway IPC stub: returns the phone guardian delivery. The real reader caches
// the result under the `phone` key, so a subsequent sync `peek` finds it. When
// `guardianBound` is false the gateway reports no guardian — simulating the
// pre-binding state whose empty result the cache would otherwise pin.
let guardianBound = true;
let ipcCalls: Array<{ route: string; input: unknown }> = [];

describe("guardian-delivery cache cold→warm transition for sync trust", () => {
  beforeEach(() => {
    ipcHandlers.set(METHOD, (params) => {
      ipcCalls.push({ route: METHOD, input: params });
      return {
        guardians: guardianBound
          ? [
              {
                channelType: "phone",
                contactId: "guardian-contact",
                address: GUARDIAN_PHONE,
                status: "active",
              },
            ]
          : [],
      };
    });
    __resetGuardianDeliveryCacheForTest();
    ipcCalls = [];
    guardianBound = true;
  });

  afterEach(() => {
    ipcHandlers.delete(METHOD);
  });

  test("cold phone cache: guardian call misclassifies until upstream warm", async () => {
    // Precondition: cold cache for phone — the sync peek would miss.
    expect(
      peekCachedGuardianDelivery({ channelTypes: ["phone"] }),
    ).toBeUndefined();

    // Sync resolve on a cold cache: no guardian snapshot → classified unknown.
    const cold = resolveActorTrust({
      assistantId: "asst-1",
      sourceChannel: "phone",
      conversationExternalId: GUARDIAN_PHONE,
      actorExternalId: GUARDIAN_PHONE,
    });
    expect(cold.trustClass).toBe("unknown");

    // A fresh read warms the phone-specific key.
    await getGuardianDeliveryFresh({ channelTypes: ["phone"] });
    expect(
      ipcCalls.some(
        (c) =>
          c.route === "resolve_guardian_delivery" &&
          JSON.stringify(c.input) ===
            JSON.stringify({ channelTypes: ["phone"] }),
      ),
    ).toBe(true);

    // The sync resolve, reading the now-warm snapshot, classifies the caller as
    // the guardian — not misclassified as `unknown`.
    const warm = resolveActorTrust({
      assistantId: "asst-1",
      sourceChannel: "phone",
      conversationExternalId: GUARDIAN_PHONE,
      actorExternalId: GUARDIAN_PHONE,
    });
    expect(warm.trustClass).toBe("guardian");
  });

  test("fresh warm bypasses a stale empty phone snapshot after a gateway-side binding", async () => {
    // An earlier setup cached an empty phone snapshot (no guardian yet). Gateway-
    // side binding writes don't invalidate the daemon cache, so the entry stays
    // warm-but-stale until the TTL.
    guardianBound = false;
    await getGuardianDelivery({ channelTypes: ["phone"] });
    expect(peekCachedGuardianDelivery({ channelTypes: ["phone"] })).toEqual([]);

    // Guardian binding now exists gateway-side. A non-force read would still
    // return the pinned empty snapshot; the fresh read bypasses it.
    guardianBound = true;
    expect(await getGuardianDelivery({ channelTypes: ["phone"] })).toEqual([]);
    await getGuardianDeliveryFresh({ channelTypes: ["phone"] });

    // The sync resolve now reads the refreshed snapshot and classifies guardian.
    const warm = resolveActorTrust({
      assistantId: "asst-1",
      sourceChannel: "phone",
      conversationExternalId: GUARDIAN_PHONE,
      actorExternalId: GUARDIAN_PHONE,
    });
    expect(warm.trustClass).toBe("guardian");
  });

  test("startup cadet-only warm leaves the phone key cold", async () => {
    // Daemon startup warms only `cadet`; that must not populate the `phone` key.
    await getGuardianDelivery({ channelTypes: ["cadet"] });
    expect(
      peekCachedGuardianDelivery({ channelTypes: ["phone"] }),
    ).toBeUndefined();
  });
});
