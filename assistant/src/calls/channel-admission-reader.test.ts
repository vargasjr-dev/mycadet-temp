/**
 * Tests for the gateway-backed channel admission policy reader.
 *
 * The reader fails closed: a gateway IPC failure resolves to `{ ok: false }`
 * so the caller denies, while an explicit `{ policy: null }` gateway answer
 * stays a successful "no enforcement" admit. These tests pin that contract,
 * the TTL cache, and that failures are never cached.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useGatewayRequests } from "../__tests__/requests-mock.js";
import {
  _clearCacheForTesting,
  getChannelAdmissionPolicy,
} from "./channel-admission-reader.js";

const gateway = useGatewayRequests();

const METHOD = "get_channel_admission_policy";

describe("getChannelAdmissionPolicy", () => {
  beforeEach(() => {
    _clearCacheForTesting();
  });

  test("returns the gateway-resolved policy and caches it within the TTL", async () => {
    gateway.on(METHOD, () => ({ policy: "guardian_only" }));

    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: "guardian_only",
    });
    // Second call within TTL is served from cache — no extra IPC round-trip.
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: "guardian_only",
    });
    expect(gateway.callCount(METHOD)).toBe(1);
  });

  test("bounds the IPC read with a short timeout so it fails closed promptly", async () => {
    gateway.on(METHOD, () => ({ policy: "guardian_only" }));

    await getChannelAdmissionPolicy("telegram");

    const call = gateway.calls(METHOD)[0];
    expect(call?.timeoutMs).toBe(1_000);
  });

  test("fails closed when IPC transport fails (undefined)", async () => {
    gateway.on(METHOD, () => undefined);
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({ ok: false });
  });

  test("an explicit no-enforcement (null) answer is a successful admit", async () => {
    gateway.on(METHOD, () => ({ policy: null }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: null,
    });
  });

  test("fails closed when the gateway transport fails", async () => {
    gateway.on(METHOD, () => {
      throw new Error("socket exploded");
    });
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({ ok: false });
  });

  test("fails closed for an invalid policy string", async () => {
    gateway.on(METHOD, () => ({ policy: "definitely-not-a-policy" }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({ ok: false });
  });

  test("caches the explicit no-enforcement (null) answer within the TTL", async () => {
    // The gateway successfully said "no enforcement" — a real, cacheable answer.
    gateway.on(METHOD, () => ({ policy: null }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: null,
    });
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: null,
    });
    expect(gateway.callCount(METHOD)).toBe(1);
  });

  test("does NOT cache a transport failure (undefined) — re-consults the gateway", async () => {
    // First setup: gateway hiccup → fail closed, NOT cached.
    gateway.on(METHOD, () => undefined);
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({ ok: false });

    // Gateway recovers: the next setup must re-attempt the IPC (not serve a
    // stale failure) and admit per the recovered answer.
    gateway.on(METHOD, () => ({ policy: "guardian_only" }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: "guardian_only",
    });
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("does NOT cache a thrown IPC error — re-consults the gateway", async () => {
    gateway.on(METHOD, () => {
      throw new Error("socket exploded");
    });
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({ ok: false });

    gateway.on(METHOD, () => ({ policy: "no_one" }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: "no_one",
    });
    expect(gateway.callCount(METHOD)).toBe(2);
  });

  test("does NOT cache a malformed shape — re-consults the gateway", async () => {
    gateway.on(METHOD, () => ({ policy: "definitely-not-a-policy" }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({ ok: false });

    gateway.on(METHOD, () => ({ policy: "guardian_only" }));
    expect(await getChannelAdmissionPolicy("telegram")).toEqual({
      ok: true,
      policy: "guardian_only",
    });
    expect(gateway.callCount(METHOD)).toBe(2);
  });
});
