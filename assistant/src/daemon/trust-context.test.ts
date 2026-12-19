import { describe, expect, test } from "bun:test";

import { TrustClass } from "@mycadet/gateway-client";

import { mockTrustContext } from "../__tests__/helpers/mock-actor-context.js";
// ── Real imports ─────────────────────────────────────────────────────
import { FALLBACK_TURN_TRUST, resolveTrustClass } from "./trust-context.js";
import { isPersonalMemoryAllowed } from "./trust-context.js";
import type { TrustContext } from "./trust-context-types.js";

// ── Tests ────────────────────────────────────────────────────────────

describe("resolveTrustClass", () => {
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

  test("does not elevate a resolved non-guardian actor", () => {
    expect(
      resolveTrustClass(mockTrustContext({ trustClass: "trusted_contact" })),
    ).toBe("trusted_contact");
    expect(resolveTrustClass(mockTrustContext({ trustClass: "unknown" }))).toBe(
      "unknown",
    );
  });

  test("does not elevate the FALLBACK_TURN_TRUST snapshot to guardian", () => {
    expect(resolveTrustClass(FALLBACK_TURN_TRUST)).toBe("unknown");
  });
});

function slack(trustClass: TrustClass): TrustContext {
  return { sourceChannel: "slack", trustClass };
}

describe("isPersonalMemoryAllowed", () => {
  test("blocks personal memory for a non-guardian Slack actor", () => {
    expect(isPersonalMemoryAllowed(slack("trusted_contact"))).toBe(false);
    expect(isPersonalMemoryAllowed(slack("unknown"))).toBe(false);
    expect(isPersonalMemoryAllowed(slack("unverified_contact"))).toBe(false);
  });

  test("allows only the guardian to see personal memory", () => {
    expect(isPersonalMemoryAllowed(slack("guardian"))).toBe(true);
    expect(isPersonalMemoryAllowed(undefined)).toBe(false);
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
