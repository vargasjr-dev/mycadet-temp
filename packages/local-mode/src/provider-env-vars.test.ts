import { describe, expect, test } from "bun:test";

import { SEARCH_PROVIDER_CATALOG } from "../../../assistant/src/providers/search-provider-catalog";
import { SEARCH_PROVIDER_ENV_VAR_NAMES } from "./provider-env-vars";

describe("CLI search provider env-var parity", () => {
  test("mirrors the canonical search provider catalog", () => {
    const expected: Record<string, string> = {};
    for (const provider of SEARCH_PROVIDER_CATALOG) {
      if (provider.envVar) expected[provider.id] = provider.envVar;
    }
    expect(SEARCH_PROVIDER_ENV_VAR_NAMES).toEqual(expected);
  });
});
