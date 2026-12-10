import { describe, expect, test } from "bun:test";

import {
  compareMatchSpecificity,
  type HostMatchKind,
  matchHostPattern,
} from "./host-pattern-match.js";
import type { CredentialInjectionTemplate } from "./policy-types.js";

describe("matchHostPattern", () => {
  // -- Exact matches --------------------------------------------------------

  test('exact match returns "exact"', () => {
    expect(matchHostPattern("api.fal.run", "api.fal.run")).toBe("exact");
  });

  test("exact match is case-insensitive", () => {
    expect(matchHostPattern("API.FAL.RUN", "api.fal.run")).toBe("exact");
    expect(matchHostPattern("api.fal.run", "API.FAL.RUN")).toBe("exact");
  });

  // -- Wildcard matches (subdomain) ----------------------------------------

  test("*.fal.run matches api.fal.run", () => {
    expect(matchHostPattern("api.fal.run", "*.fal.run")).toBe("wildcard");
  });

  test("*.fal.run matches deep.sub.fal.run", () => {
    expect(matchHostPattern("deep.sub.fal.run", "*.fal.run")).toBe("wildcard");
  });

  test("wildcard match is case-insensitive", () => {
    expect(matchHostPattern("API.FAL.RUN", "*.fal.run")).toBe("wildcard");
  });

  // -- Wildcard does NOT match apex by default ------------------------------

  test("*.fal.run does NOT match fal.run by default", () => {
    expect(matchHostPattern("fal.run", "*.fal.run")).toBe("none");
  });

  // -- Wildcard matches apex when includeApexForWildcard = true -------------

  test("*.fal.run matches fal.run when apex inclusion enabled", () => {
    expect(
      matchHostPattern("fal.run", "*.fal.run", {
        includeApexForWildcard: true,
      }),
    ).toBe("wildcard");
  });

  test("apex inclusion is case-insensitive", () => {
    expect(
      matchHostPattern("FAL.RUN", "*.fal.run", {
        includeApexForWildcard: true,
      }),
    ).toBe("wildcard");
  });

  // -- Security: no partial suffix matches ----------------------------------

  test("*.fal.run does NOT match evil.fal.run.attacker.com", () => {
    expect(matchHostPattern("evil.fal.run.attacker.com", "*.fal.run")).toBe(
      "none",
    );
  });

  test("*.fal.run does NOT match notfal.run", () => {
    expect(matchHostPattern("notfal.run", "*.fal.run")).toBe("none");
    expect(
      matchHostPattern("notfal.run", "*.fal.run", {
        includeApexForWildcard: true,
      }),
    ).toBe("none");
  });

  // -- No match -------------------------------------------------------------

  test('returns "none" for completely different hosts', () => {
    expect(matchHostPattern("api.openai.com", "*.fal.run")).toBe("none");
  });

  test('returns "none" for non-wildcard pattern that does not match', () => {
    expect(matchHostPattern("other.fal.run", "api.fal.run")).toBe("none");
  });
});

describe("compareMatchSpecificity", () => {
  test("exact is more specific than wildcard", () => {
    expect(compareMatchSpecificity("exact", "wildcard")).toBeLessThan(0);
  });

  test("wildcard is more specific than none", () => {
    expect(compareMatchSpecificity("wildcard", "none")).toBeLessThan(0);
  });

  test("exact is more specific than none", () => {
    expect(compareMatchSpecificity("exact", "none")).toBeLessThan(0);
  });

  test("same kind returns 0", () => {
    expect(compareMatchSpecificity("exact", "exact")).toBe(0);
    expect(compareMatchSpecificity("wildcard", "wildcard")).toBe(0);
    expect(compareMatchSpecificity("none", "none")).toBe(0);
  });

  test("none is less specific than wildcard", () => {
    expect(compareMatchSpecificity("none", "wildcard")).toBeGreaterThan(0);
  });

  test("wildcard is less specific than exact", () => {
    expect(compareMatchSpecificity("wildcard", "exact")).toBeGreaterThan(0);
  });

  test("can be used to sort matches by specificity (most specific first)", () => {
    const matches: HostMatchKind[] = [
      "none",
      "exact",
      "wildcard",
      "none",
      "exact",
    ];
    const sorted = [...matches].sort(compareMatchSpecificity);
    expect(sorted).toEqual(["exact", "exact", "wildcard", "none", "none"]);
  });
});

/**
 * Extracted rewrite candidate selection logic — mirrors what session-manager's
 * rewriteCallback does internally. This allows testing the selection algorithm
 * without standing up a full MITM proxy server.
 */
function selectRewriteCandidate(
  hostname: string,
  templates: Map<string, CredentialInjectionTemplate[]>,
): { credId: string; tpl: CredentialInjectionTemplate } | "ambiguous" | "none" {
  const perCredentialBest: {
    credId: string;
    tpl: CredentialInjectionTemplate;
  }[] = [];

  for (const [credId, tpls] of templates) {
    let bestMatch: HostMatchKind = "none";
    let bestCandidates: CredentialInjectionTemplate[] = [];

    for (const tpl of tpls) {
      if (tpl.injectionType === "query") {
        continue;
      }
      const match = matchHostPattern(hostname, tpl.hostPattern, {
        includeApexForWildcard: true,
      });
      if (match === "none") {
        continue;
      }

      const cmp = compareMatchSpecificity(match, bestMatch);
      if (cmp < 0) {
        bestMatch = match;
        bestCandidates = [tpl];
      } else if (cmp === 0) {
        bestCandidates.push(tpl);
      }
    }

    if (bestCandidates.length === 1) {
      perCredentialBest.push({ credId, tpl: bestCandidates[0] });
    } else if (bestCandidates.length > 1) {
      return "ambiguous";
    }
  }

  if (perCredentialBest.length === 0) {
    return "none";
  }
  if (perCredentialBest.length > 1) {
    return "ambiguous";
  }
  return perCredentialBest[0];
}

function headerTemplate(
  hostPattern: string,
  headerName = "Authorization",
  valuePrefix = "Key ",
): CredentialInjectionTemplate {
  return { hostPattern, injectionType: "header", headerName, valuePrefix };
}

function queryTemplate(
  hostPattern: string,
  queryParamName: string,
): CredentialInjectionTemplate {
  return { hostPattern, injectionType: "query", queryParamName };
}

describe("MITM rewrite candidate selection (specificity-aligned)", () => {
  test("one credential with fal.run + *.fal.run injects exact once", () => {
    const templates = new Map([
      [
        "cred-fal",
        [
          headerTemplate("fal.run", "Authorization", "Key "),
          headerTemplate("*.fal.run", "Authorization", "Key "),
        ],
      ],
    ]);
    const result = selectRewriteCandidate("fal.run", templates);
    expect(result).not.toBe("ambiguous");
    expect(result).not.toBe("none");
    if (typeof result === "object") {
      expect(result.credId).toBe("cred-fal");
      expect(result.tpl.hostPattern).toBe("fal.run");
    }
  });

  test("one credential with only wildcard matches bare domain via apex inclusion", () => {
    const templates = new Map([["cred-fal", [headerTemplate("*.fal.run")]]]);
    const result = selectRewriteCandidate("fal.run", templates);
    expect(result).not.toBe("ambiguous");
    expect(result).not.toBe("none");
    if (typeof result === "object") {
      expect(result.credId).toBe("cred-fal");
    }
  });

  test("two credentials matching same host still blocks (ambiguous)", () => {
    const templates = new Map([
      ["cred-a", [headerTemplate("*.fal.run", "Authorization")]],
      ["cred-b", [headerTemplate("*.fal.run", "X-Api-Key")]],
    ]);
    const result = selectRewriteCandidate("api.fal.run", templates);
    expect(result).toBe("ambiguous");
  });

  test("no match returns none", () => {
    const templates = new Map([
      ["cred-openai", [headerTemplate("*.openai.com")]],
    ]);
    const result = selectRewriteCandidate("api.fal.run", templates);
    expect(result).toBe("none");
  });

  test("query templates are excluded from candidate selection", () => {
    const templates = new Map([
      [
        "cred-gcp",
        [
          queryTemplate("maps.googleapis.com", "key"),
          headerTemplate("maps.googleapis.com"),
        ],
      ],
    ]);
    const result = selectRewriteCandidate("maps.googleapis.com", templates);
    expect(result).not.toBe("ambiguous");
    if (typeof result === "object") {
      expect(result.tpl.injectionType).toBe("header");
    }
  });

  test("same credential equal-specificity tie returns ambiguous", () => {
    const templates = new Map([
      [
        "cred-dual",
        [
          headerTemplate("api.fal.run", "Authorization", "Key "),
          headerTemplate("api.fal.run", "X-Api-Key", "Bearer "),
        ],
      ],
    ]);
    const result = selectRewriteCandidate("api.fal.run", templates);
    expect(result).toBe("ambiguous");
  });
});
