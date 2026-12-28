import { describe, expect, test } from "bun:test";

import { SEARCH_PROVIDER_CATALOG } from "@mycadet/shared/providers/search-provider-catalog";
import { SEARCH_PROVIDER_ENV_VAR_NAMES } from "./provider-env-vars";

describe("Operator search provider env-var parity", () => {
  test("mirrors the canonical search provider catalog", () => {
    const expected: Record<string, string> = {};
    for (const provider of SEARCH_PROVIDER_CATALOG) {
      if (provider.envVar) expected[provider.id] = provider.envVar;
    }
    expect(SEARCH_PROVIDER_ENV_VAR_NAMES).toEqual(expected);
  });
});
