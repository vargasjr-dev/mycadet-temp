import { expect, test } from "bun:test";

import { getLocalCategorySlugs } from "./categories-cache.js";

test("resolves the local skill categories", () => {
  const slugs = getLocalCategorySlugs();
  expect(slugs.has("development")).toBe(true);
  expect(slugs.has("system")).toBe(true);
});
