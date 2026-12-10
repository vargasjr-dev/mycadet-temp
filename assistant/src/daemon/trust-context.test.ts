import { beforeEach, describe, expect, test } from "bun:test";
import { afterEach } from "bun:test";

import { TrustClass } from "@mycadet/gateway-client";

import { mockTrustContext } from "../__tests__/helpers/mock-actor-context.js";
// ── Real imports ─────────────────────────────────────────────────────
import { FALLBACK_TURN_TRUST, resolveTrustClass } from "./trust-context.js";
import { isPersonalMemoryAllowed } from "./trust-context.js";
import type { TrustContext } from "./trust-context-types.js";

// ── Tests ────────────────────────────────────────────────────────────

describe("resolveTrustClass", () => {
  beforeEach(() => {
    delete process.env.DISABLE_HTTP_AUTH;
  });

  test("returns guardian context trust class when auth is enabled", () => {
    const ctx: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "trusted_contact",
    };
    expect(resolveTrustClass(ctx)).toBe("trusted_contact");
  });

  test("returns 'unknown' when trustContext is undefined", () => {
    expect(resolveTrustClass(undefined)).toBe("unknown");
  });

  test("does not elevate a resolved non-guardian actor when HTTP auth is disabled", () => {
    // DISABLE_HTTP_AUTH is the standing config in cloud-managed deployments,
    // so a resolved channel actor's class must survive it — otherwise a
    // non-guardian Slack/phone contact would be treated as the guardian
    // (LUM-2669). Only an unresolved (local/native) turn is elevated; see below.
    process.env.DISABLE_HTTP_AUTH = "true";
    expect(
      resolveTrustClass(mockTrustContext({ trustClass: "trusted_contact" })),
    ).toBe("trusted_contact");
    expect(resolveTrustClass(mockTrustContext({ trustClass: "unknown" }))).toBe(
      "unknown",
    );
  });

  test("treats an unresolved (local/native) turn as guardian when HTTP auth is disabled", () => {
    // Local/native turns reach the daemon without a channel-resolved
    // trustContext; in an auth-disabled (local) deployment that actor is the
    // guardian, so control-plane gates don't block local development.
    process.env.DISABLE_HTTP_AUTH = "true";
    expect(resolveTrustClass(undefined)).toBe("guardian");
  });

  test("does not elevate the FALLBACK_TURN_TRUST snapshot to guardian when HTTP auth is disabled", () => {
    // conversation-tool-setup substitutes FALLBACK_TURN_TRUST (a *present*,
    // unknown-class context) when no per-turn snapshot has been captured. Because
    // it is a resolved context -- not `undefined` -- the dev-bypass must not
    // elevate it: the fallback's documented bias-to-unknown has to survive
    // DISABLE_HTTP_AUTH so a missing snapshot can't grant guardian trust. This is
    // the fail-safe sibling to LUM-2665; see LUM-2669.
    process.env.DISABLE_HTTP_AUTH = "true";
    expect(resolveTrustClass(FALLBACK_TURN_TRUST)).toBe("unknown");
  });
});

/**
 * Security regression test for the personal-memory trust gate under
 * DISABLE_HTTP_AUTH.
 *
 * `isPersonalMemoryAllowed` derives trust from `resolveTrustClass`, which only
 * elevates an *unresolved* actor to guardian under DISABLE_HTTP_AUTH (the
 * standing config in cloud-managed deployments). A resolved non-guardian
 * channel actor must therefore be denied personal memory even with auth
 * disabled — otherwise the guardian's memory leaks to Slack/phone contacts in
 * the cloud. See LUM-2669. These cases fail on the pre-fix behavior.
 *
 * Uses process.env directly (not a module mock) since isHttpAuthDisabled()
 * reads DISABLE_HTTP_AUTH live.
 */

function slack(trustClass: TrustClass): TrustContext {
  return { sourceChannel: "slack", trustClass };
}

let prior: string | undefined;

beforeEach(() => {
  // Platform-managed / dev-bypass posture: the flag is on process-wide.
  prior = process.env.DISABLE_HTTP_AUTH;
  process.env.DISABLE_HTTP_AUTH = "true";
});

afterEach(() => {
  if (prior === undefined) {
    delete process.env.DISABLE_HTTP_AUTH;
  } else {
    process.env.DISABLE_HTTP_AUTH = prior;
  }
});

describe("isPersonalMemoryAllowed — no exposure to non-guardian channel actors under DISABLE_HTTP_AUTH", () => {
  test("blocks personal memory for a non-guardian Slack actor even with auth disabled", () => {
    expect(isPersonalMemoryAllowed(slack("trusted_contact"))).toBe(false);
    expect(isPersonalMemoryAllowed(slack("unknown"))).toBe(false);
    expect(isPersonalMemoryAllowed(slack("unverified_contact"))).toBe(false);
  });

  test("allows personal memory for the guardian and for local / native turns", () => {
    expect(isPersonalMemoryAllowed(slack("guardian"))).toBe(true);
    // Local/native turn: no actor bound at all. `resolveTrustClass` elevates
    // this to guardian under a disabled-auth posture, so identity resolution
    // admits it rather than the memory gate carving out an exception.
    expect(isPersonalMemoryAllowed(undefined)).toBe(true);
  });

  test("blocks personal memory for the fail-closed fallback trust", () => {
    // `{cadet, unknown}` is FALLBACK_TURN_TRUST, not an internal flow: it is
    // what the daemon substitutes when no per-turn actor was captured. Its own
    // contract is to bias to `unknown` "so a missing snapshot cannot
    // accidentally grant elevated trust", and every other consumer treats it
    // as low-trust and never guardian. Personal memory is elevated trust, so
    // the gate has to agree with them.
    expect(isPersonalMemoryAllowed(FALLBACK_TURN_TRUST)).toBe(false);
    // And a resolved non-guardian is denied on the console for the same
    // reason: a surface is not an actor.
    expect(
      isPersonalMemoryAllowed({
        sourceChannel: "cadet",
        trustClass: "unverified_contact",
      }),
    ).toBe(false);
  });
});
