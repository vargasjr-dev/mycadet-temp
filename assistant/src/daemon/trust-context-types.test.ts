import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, test } from "bun:test";

import { sameTrustIdentity, type TrustContext } from "./trust-context-types.js";

function contactTrust(overrides: Partial<TrustContext> = {}): TrustContext {
  return {
    trustClass: "trusted_contact",
    sourceChannel: "slack",
    requesterExternalUserId: "U12345678",
    requesterContactId: "contact-abc",
    ...overrides,
  };
}

describe("sameTrustIdentity", () => {
  test("two identical contact contexts compare equal", () => {
    expect(sameTrustIdentity(contactTrust(), contactTrust())).toBe(true);
  });

  test("a different contact id is a different actor", () => {
    expect(
      sameTrustIdentity(
        contactTrust({ requesterContactId: "contact-abc" }),
        contactTrust({ requesterContactId: "contact-xyz" }),
      ),
    ).toBe(false);
  });
});

it("guardianPrincipalId is not typed as string | null in TrustContext", () => {
  const source = readFileSync(
    join(import.meta.dir, "trust-context-types.ts"),
    "utf-8",
  );

  // Extract the TrustContext interface block
  const ifaceStart = source.indexOf("export interface TrustContext");
  expect(ifaceStart).toBeGreaterThan(-1);

  const blockStart = source.indexOf("{", ifaceStart);
  let braceDepth = 0;
  let blockEnd = blockStart;
  for (let i = blockStart; i < source.length; i++) {
    if (source[i] === "{") {
      braceDepth++;
    }
    if (source[i] === "}") {
      braceDepth--;
    }
    if (braceDepth === 0) {
      blockEnd = i + 1;
      break;
    }
  }
  const block = source.slice(blockStart, blockEnd);

  // guardianPrincipalId should NOT be typed as `string | null`
  const principalLine = block
    .split("\n")
    .find((l) => l.includes("guardianPrincipalId"));
  expect(
    principalLine,
    "Expected to find guardianPrincipalId in TrustContext",
  ).toBeDefined();

  expect(
    principalLine!.includes("string | null") ||
      principalLine!.includes("null | string"),
    "guardianPrincipalId must not be typed as nullable in TrustContext. " +
      "Use `guardianPrincipalId?: string` (optional, non-nullable) instead. " +
      `Found: "${principalLine!.trim()}"`,
  ).toBe(false);

  // The field must remain optional (has `?`) — channels where no guardian
  // principal exists should be able to omit it.
  expect(
    /guardianPrincipalId\s*\?/.test(principalLine!),
    "guardianPrincipalId must remain optional (`?:`) in TrustContext. " +
      "Channels without a guardian principal need to omit this field. " +
      `Found: "${principalLine!.trim()}"`,
  ).toBe(true);
});
